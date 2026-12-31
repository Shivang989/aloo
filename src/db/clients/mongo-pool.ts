import { MongoClient, Db } from "mongodb";
import { CircuitBreaker } from "../../resilience/circuit-breaker";
import { logger } from "../../observability/logger";
import { ShardIdentityMismatchError, ShardUnavailableError } from "../errors";
import type { ShardHealthSnapshot } from "./postgres-pool";

export interface MongoShardMetaDoc {
  _id: string;
  shard_id: number;
  family: string;
  routing_version: string;
}

export interface MongoClientLike {
  connect(): Promise<unknown>;
  db(dbName?: string): Pick<Db, "command" | "collection">;
  close(): Promise<void>;
}

export type MongoClientFactory = (uri: string, shardId: number) => MongoClientLike;

export class MongoShardPool {
  public readonly shardCount: number;
  public readonly routingVersion: string;
  private readonly endpoints: string[];
  private readonly clients: Array<MongoClientLike | null>;
  private readonly circuits: CircuitBreaker[];
  private readonly states: Array<"connected" | "degraded" | "uninitialized">;
  private readonly factory: MongoClientFactory;

  constructor(params: {
    endpoints: string[];
    routingVersion: string;
    maxPoolSize?: number;
    clientFactory?: MongoClientFactory;
  }) {
    if (params.endpoints.length === 0) {
      throw new Error("MongoShardPool requires at least one endpoint.");
    }
    this.endpoints = [...params.endpoints];
    this.shardCount = this.endpoints.length;
    this.routingVersion = params.routingVersion;
    const maxPoolSize = params.maxPoolSize ?? 8;
    this.factory =
      params.clientFactory ??
      ((uri) =>
        new MongoClient(uri, {
          maxPoolSize,
          connectTimeoutMS: 5_000,
          serverSelectionTimeoutMS: 5_000,
        }));
    this.clients = new Array(this.shardCount).fill(null);
    this.states = new Array(this.shardCount).fill("uninitialized");
    this.circuits = this.endpoints.map(
      (_u, idx) =>
        new CircuitBreaker({
          name: `mongo_shard_${idx}`,
          failureThreshold: 3,
          resetTimeoutMs: 15_000,
          maxHalfOpenProbes: 1,
        })
    );
  }

  private assertValidShardId(shardId: number): void {
    if (!Number.isInteger(shardId) || shardId < 0 || shardId >= this.shardCount) {
      throw new RangeError(
        `Invalid MongoDB shardId=${shardId} (expected 0..${this.shardCount - 1})`
      );
    }
  }

  public getDb(shardId: number): Pick<Db, "command" | "collection"> {
    this.assertValidShardId(shardId);
    const client = this.clients[shardId];
    if (!client) {
      throw new ShardUnavailableError("mongo", shardId, "not_initialized");
    }
    return client.db();
  }

  public async initAll(options: { verifyShardMeta?: boolean } = {}): Promise<void> {
    const verifyMeta = options.verifyShardMeta ?? true;
    for (let i = 0; i < this.shardCount; i++) {
      if (!this.clients[i]) {
        this.clients[i] = this.factory(this.endpoints[i], i);
      }
      await this.clients[i]!.connect();
      await this.clients[i]!.db().command({ ping: 1 });
      if (verifyMeta) {
        await this.assertShardMeta(i);
      }
      this.circuits[i].recordSuccess();
      this.states[i] = "connected";
    }
  }

  public async assertShardMeta(shardId: number): Promise<void> {
    const db = this.getDb(shardId);
    const doc = await db
      .collection<MongoShardMetaDoc>("shard_meta")
      .findOne({ _id: "singleton" });
    if (!doc) {
      throw new ShardIdentityMismatchError("mongo", shardId, "missing shard_meta doc");
    }
    if (
      Number(doc.shard_id) !== shardId ||
      doc.family !== "mongo" ||
      doc.routing_version !== this.routingVersion
    ) {
      throw new ShardIdentityMismatchError(
        "mongo",
        shardId,
        `shard_id=${doc.shard_id}, family=${doc.family}, routing_version=${doc.routing_version}`
      );
    }
  }

  // Uniform Option B indexes — invoked explicitly during provisioning/migration.
  public async ensureIndexes(shardId: number): Promise<void> {
    const db = this.getDb(shardId);
    await Promise.all([
      db.collection("user_documents").createIndex({ user_id: 1 }, { unique: true }),
      db.collection("group_documents").createIndex({ chat_id: 1 }, { unique: true }),
      db.collection("game_events").createIndex({ entity_type: 1, entity_id: 1, created_at: -1 }),
      db.collection("market_metadata").createIndex({ item_id: 1 }, { unique: true }),
      db.collection("media_metadata").createIndex({ object_id: 1 }, { unique: true }),
      db.collection("bot_config_documents").createIndex({ key: 1 }, { unique: true }),
    ]);
    logger.info("mongo_shard_indexes_ensured", { shardId });
  }

  public async executeOnShard<T>(
    shardId: number,
    fn: (db: Pick<Db, "command" | "collection">) => Promise<T>
  ): Promise<T> {
    this.assertValidShardId(shardId);
    const client = this.clients[shardId];
    if (!client) {
      throw new ShardUnavailableError("mongo", shardId, "not_initialized");
    }
    const circuit = this.circuits[shardId];
    if (!circuit.tryAcquireProbe()) {
      this.states[shardId] = "degraded";
      throw new ShardUnavailableError("mongo", shardId, "circuit_open");
    }
    try {
      const result = await fn(client.db());
      circuit.recordSuccess();
      this.states[shardId] = "connected";
      return result;
    } catch (err) {
      if (!(err instanceof ShardIdentityMismatchError)) {
        circuit.recordFailure(err);
        this.states[shardId] = "degraded";
      }
      throw err;
    }
  }

  public async pingShard(shardId: number): Promise<boolean> {
    try {
      await this.executeOnShard(shardId, (db) => db.command({ ping: 1 }));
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
        await client.close().catch(() => undefined);
      })
    );
  }
}
