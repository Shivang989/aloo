import { Pool, PoolClient, PoolConfig } from "pg";
import { CircuitBreaker } from "../../resilience/circuit-breaker";
import { logger } from "../../observability/logger";
import { ShardIdentityMismatchError, ShardUnavailableError } from "../errors";

export interface PgShardMetaRow {
  shard_id: number;
  family: string;
  routing_version: string;
}

export interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
  connect(): Promise<PoolClient>;
  end(): Promise<void>;
  on?(event: string, listener: (err: Error) => void): unknown;
}

export interface ShardHealthSnapshot {
  shardId: number;
  state: "connected" | "degraded" | "uninitialized";
  circuit: ReturnType<CircuitBreaker["getSnapshot"]>;
}

export function buildShardPostgresPoolConfig(
  connectionString: string,
  maxConnections: number = 6
): PoolConfig {
  let ssl: PoolConfig["ssl"] = { rejectUnauthorized: false };
  try {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
    const isLoopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1";

    if (sslMode === "disable" || (isLoopback && !sslMode)) {
      ssl = false;
    } else if (sslMode === "verify-full" || sslMode === "verify-ca") {
      ssl = { rejectUnauthorized: true };
    } else {
      ssl = { rejectUnauthorized: false };
    }
  } catch {
    ssl = { rejectUnauthorized: false };
  }

  return {
    connectionString,
    max: maxConnections,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl,
  };
}

export type PgPoolFactory = (
  connectionString: string,
  shardId: number,
  maxConnections: number
) => PgPoolLike;

export class PostgresShardPool {
  public readonly shardCount: number;
  public readonly routingVersion: string;
  private readonly pools: Array<PgPoolLike | null>;
  private readonly circuits: CircuitBreaker[];
  private readonly states: Array<"connected" | "degraded" | "uninitialized">;
  private readonly endpoints: string[];
  private readonly maxConnections: number;
  private readonly factory: PgPoolFactory;

  constructor(params: {
    endpoints: string[];
    routingVersion: string;
    maxConnectionsPerShard?: number;
    poolFactory?: PgPoolFactory;
  }) {
    if (params.endpoints.length === 0) {
      throw new Error("PostgresShardPool requires at least one endpoint.");
    }
    this.endpoints = [...params.endpoints];
    this.shardCount = this.endpoints.length;
    this.routingVersion = params.routingVersion;
    this.maxConnections = params.maxConnectionsPerShard ?? 6;
    this.factory =
      params.poolFactory ??
      ((url, _shardId, max) => new Pool(buildShardPostgresPoolConfig(url, max)));
    this.pools = new Array(this.shardCount).fill(null);
    this.states = new Array(this.shardCount).fill("uninitialized");
    this.circuits = this.endpoints.map(
      (_u, idx) =>
        new CircuitBreaker({
          name: `pg_shard_${idx}`,
          failureThreshold: 3,
          resetTimeoutMs: 15_000,
          maxHalfOpenProbes: 1,
        })
    );
  }

  private assertValidShardId(shardId: number): void {
    if (!Number.isInteger(shardId) || shardId < 0 || shardId >= this.shardCount) {
      throw new RangeError(
        `Invalid PostgreSQL shardId=${shardId} (expected 0..${this.shardCount - 1})`
      );
    }
  }

  public getPool(shardId: number): PgPoolLike {
    this.assertValidShardId(shardId);
    const pool = this.pools[shardId];
    if (!pool) {
      throw new ShardUnavailableError("postgres", shardId, "not_initialized");
    }
    return pool;
  }

  public async initAll(options: { verifyShardMeta?: boolean } = {}): Promise<void> {
    const verifyMeta = options.verifyShardMeta ?? true;
    for (let i = 0; i < this.shardCount; i++) {
      if (!this.pools[i]) {
        const pool = this.factory(this.endpoints[i], i, this.maxConnections);
        pool.on?.("error", (err) => {
          logger.error("pg_shard_pool_error", { shardId: i, error: err });
        });
        this.pools[i] = pool;
      }
      await this.pools[i]!.query("SELECT 1");
      if (verifyMeta) {
        await this.assertShardMeta(i);
      }
      this.circuits[i].recordSuccess();
      this.states[i] = "connected";
    }
  }

  public async assertShardMeta(shardId: number): Promise<void> {
    const pool = this.getPool(shardId);
    const res = await pool.query(
      "SELECT shard_id, family, routing_version FROM shard_meta WHERE id = 1 LIMIT 1"
    );
    if (!res.rows || res.rows.length === 0) {
      throw new ShardIdentityMismatchError("postgres", shardId, "missing shard_meta row");
    }
    const row = res.rows[0] as PgShardMetaRow;
    const actualShardId = Number(row.shard_id);
    if (
      actualShardId !== shardId ||
      row.family !== "postgres" ||
      row.routing_version !== this.routingVersion
    ) {
      throw new ShardIdentityMismatchError(
        "postgres",
        shardId,
        `shard_id=${row.shard_id}, family=${row.family}, routing_version=${row.routing_version}`
      );
    }
  }

  // Fails closed on open circuit or shard failure; never redirects writes to another shard.
  public async executeOnShard<T>(
    shardId: number,
    fn: (pool: PgPoolLike) => Promise<T>
  ): Promise<T> {
    this.assertValidShardId(shardId);
    const pool = this.pools[shardId];
    if (!pool) {
      throw new ShardUnavailableError("postgres", shardId, "not_initialized");
    }
    const circuit = this.circuits[shardId];
    if (!circuit.tryAcquireProbe()) {
      this.states[shardId] = "degraded";
      throw new ShardUnavailableError("postgres", shardId, "circuit_open");
    }
    try {
      const result = await fn(pool);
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

  public async withTransaction<T>(
    shardId: number,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    return this.executeOnShard(shardId, async (pool) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    });
  }

  public async pingShard(shardId: number): Promise<boolean> {
    try {
      await this.executeOnShard(shardId, (pool) => pool.query("SELECT 1"));
      return true;
    } catch {
      return false;
    }
  }

  public async pingAll(): Promise<boolean[]> {
    return Promise.all(
      Array.from({ length: this.shardCount }, (_, i) => this.pingShard(i))
    );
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
      this.pools.map(async (pool, i) => {
        if (!pool) return;
        this.pools[i] = null;
        this.states[i] = "uninitialized";
        await pool.end().catch(() => undefined);
      })
    );
  }
}
