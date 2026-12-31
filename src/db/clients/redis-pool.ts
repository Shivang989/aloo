import Redis from "ioredis";
import { CircuitBreaker } from "../../resilience/circuit-breaker";
import { logger } from "../../observability/logger";
import { ShardUnavailableError } from "../errors";
import type { ShardHealthSnapshot } from "./postgres-pool";

export interface RedisClientLike {
  status: string;
  connect(): Promise<unknown>;
  ping(): Promise<string>;
  quit(): Promise<unknown>;
  disconnect(): void;
  on?(event: string, listener: (err: Error) => void): unknown;
}

export type RedisClientFactory = (url: string, shardId: number) => RedisClientLike;

function normalizeRedisUrl(rawUrl: string): string {
  let cleaned = rawUrl.trim();
  const match = cleaned.match(/(rediss?:\/\/[^\s'"]+)/i);
  if (match) cleaned = match[1];
  if (cleaned.includes("upstash.io") && cleaned.startsWith("redis://")) {
    cleaned = cleaned.replace(/^redis:\/\//i, "rediss://");
  }
  return cleaned;
}

export class RedisShardPool {
  public readonly shardCount: number;
  private readonly endpoints: string[];
  private readonly clients: Array<RedisClientLike | null>;
  private readonly circuits: CircuitBreaker[];
  private readonly states: Array<"connected" | "degraded" | "uninitialized">;
  private readonly factory: RedisClientFactory;

  constructor(params: { endpoints: string[]; clientFactory?: RedisClientFactory }) {
    if (params.endpoints.length === 0) {
      throw new Error("RedisShardPool requires at least one endpoint.");
    }
    this.endpoints = params.endpoints.map(normalizeRedisUrl);
    this.shardCount = this.endpoints.length;
    this.clients = new Array(this.shardCount).fill(null);
    this.states = new Array(this.shardCount).fill("uninitialized");
    this.factory =
      params.clientFactory ??
      ((url) => {
        const isTls = url.startsWith("rediss://");
        return new Redis(url, {
          maxRetriesPerRequest: 1,
          connectTimeout: 5_000,
          lazyConnect: true,
          enableReadyCheck: true,
          tls: isTls ? { rejectUnauthorized: false } : undefined,
          retryStrategy(times) {
            return Math.min(times * 500, 10_000);
          },
        });
      });
    this.circuits = this.endpoints.map(
      (_u, idx) =>
        new CircuitBreaker({
          name: `redis_shard_${idx}`,
          failureThreshold: 3,
          resetTimeoutMs: 15_000,
          maxHalfOpenProbes: 1,
        })
    );
  }

  private assertValidShardId(shardId: number): void {
    if (!Number.isInteger(shardId) || shardId < 0 || shardId >= this.shardCount) {
      throw new RangeError(
        `Invalid Redis shardId=${shardId} (expected 0..${this.shardCount - 1})`
      );
    }
  }

  public async initAll(): Promise<boolean[]> {
    return Promise.all(
      Array.from({ length: this.shardCount }, async (_, i) => {
        if (!this.clients[i]) {
          const client = this.factory(this.endpoints[i], i);
          client.on?.("error", (err) => {
            logger.warn("redis_shard_runtime_error", { shardId: i, error: err });
          });
          this.clients[i] = client;
        }
        try {
          if (this.clients[i]!.status === "wait") {
            await this.clients[i]!.connect();
          }
          await this.clients[i]!.ping();
          this.circuits[i].recordSuccess();
          this.states[i] = "connected";
          return true;
        } catch (err) {
          this.circuits[i].recordFailure(err);
          this.states[i] = "degraded";
          logger.warn("redis_shard_init_degraded", { shardId: i, error: err });
          return false;
        }
      })
    );
  }

  public getClient(shardId: number): RedisClientLike | null {
    this.assertValidShardId(shardId);
    const client = this.clients[shardId];
    if (!client || client.status !== "ready") return null;
    return client;
  }

  // Fails cleanly on open circuit or disconnected shard; never routes to another shard.
  public async runOnShard<T>(
    shardId: number,
    op: (client: RedisClientLike) => Promise<T>
  ): Promise<T> {
    this.assertValidShardId(shardId);
    const client = this.clients[shardId];
    if (!client || client.status !== "ready") {
      this.states[shardId] = client ? "degraded" : "uninitialized";
      throw new ShardUnavailableError("redis", shardId, client ? "not_ready" : "not_initialized");
    }
    const circuit = this.circuits[shardId];
    if (!circuit.tryAcquireProbe()) {
      this.states[shardId] = "degraded";
      throw new ShardUnavailableError("redis", shardId, "circuit_open");
    }
    try {
      const value = await op(client);
      circuit.recordSuccess();
      this.states[shardId] = "connected";
      return value;
    } catch (err) {
      circuit.recordFailure(err);
      this.states[shardId] = "degraded";
      throw err;
    }
  }

  public async pingShard(shardId: number): Promise<boolean> {
    try {
      await this.runOnShard(shardId, (c) => c.ping());
      return true;
    } catch {
      return false;
    }
  }

  public getHealthSnapshots(): ShardHealthSnapshot[] {
    return this.states.map((state, shardId) => ({
      shardId,
      state,
      circuit: this.circuits[shardId].getSnapshot(),
    }));
  }

  public async closeAll(): Promise<void> {
    await Promise.all(
      this.clients.map(async (client, i) => {
        if (!client) return;
        this.clients[i] = null;
        this.states[i] = "uninitialized";
        try {
          await client.quit();
        } catch {
          client.disconnect();
        }
      })
    );
  }
}
