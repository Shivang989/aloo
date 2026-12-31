import { describe, it, expect, vi, afterEach } from "vitest";
import { loadArchitectureConfig } from "../../src/db/config";
import { DatabaseManager } from "../../src/db/manager";
import {
  PostgresShardPool,
  buildShardPostgresPoolConfig,
  PgPoolLike,
} from "../../src/db/clients/postgres-pool";
import { RedisShardPool, RedisClientLike } from "../../src/db/clients/redis-pool";
import { MongoShardPool, MongoClientLike } from "../../src/db/clients/mongo-pool";
import { ShardIdentityMismatchError, ShardUnavailableError } from "../../src/db/errors";
import { userKey, groupKey, campaignKey } from "../../src/db/router/entity-keys";
import {
  acquireWorkerLease,
  renewWorkerLease,
  releaseWorkerLease,
} from "../../src/database/cache";
import * as redisClientMod from "../../src/database/clients/redis";

function makeShardedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ROUTING_MODE: "sharded_rw",
    ROUTING_VERSION: "v1",
    TOTAL_SLOTS: "1024",
    PG_SHARD_COUNT: "8",
    MONGO_SHARD_COUNT: "8",
    REDIS_SHARD_COUNT: "8",
  };
  for (let i = 0; i < 8; i++) {
    env[`REDIS_SHARD_${i}_URL`] = `redis://127.0.0.1:${16380 + i}`;
    env[`MONGO_SHARD_${i}_URI`] = `mongodb://127.0.0.1:${27020 + i}/aloo_shard_${i}`;
    env[`PG_SHARD_${i}_URL`] = `postgresql://dev:pass@127.0.0.1:${15432 + i}/aloo_shard_${i}?sslmode=disable`;
  }
  return env;
}

function makeFakePgPool(shardId: number, overrideMeta?: Record<string, unknown>): PgPoolLike {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM shard_meta")) {
        if (overrideMeta && "empty" in overrideMeta) return { rows: [] };
        return {
          rows: [
            overrideMeta ?? {
              shard_id: shardId,
              family: "postgres",
              routing_version: "v1",
            },
          ],
        };
      }
      return { rows: [{ ok: 1 }] };
    }),
    connect: vi.fn(async () => ({
      query: vi.fn(async () => ({ rows: [] })),
      release: vi.fn(),
    })) as any,
    end: vi.fn(async () => undefined),
  };
}

function makeFakeMongoClient(
  shardId: number,
  overrideDoc?: Record<string, unknown> | null
): MongoClientLike {
  return {
    connect: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    db: () =>
      ({
        command: vi.fn(async () => ({ ok: 1 })),
        collection: (name: string) => ({
          findOne: vi.fn(async () => {
            if (name !== "shard_meta") return null;
            if (overrideDoc !== undefined) return overrideDoc;
            return {
              _id: "singleton",
              shard_id: shardId,
              family: "mongo",
              routing_version: "v1",
            };
          }),
          createIndex: vi.fn(async () => `${name}_idx`),
        }),
      }) as any,
  };
}

function makeFakeRedisClient(): RedisClientLike {
  return {
    status: "ready",
    connect: vi.fn(async () => undefined),
    ping: vi.fn(async () => "PONG"),
    quit: vi.fn(async () => "OK"),
    disconnect: vi.fn(),
  };
}

describe("Architecture Step 3B: Shard Pools, Option B Mongo, DatabaseManager & Lease Renewal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles SSL mode properly in buildShardPostgresPoolConfig", () => {
    expect(buildShardPostgresPoolConfig("postgresql://u:p@pg-0:5432/db?sslmode=disable").ssl).toBe(
      false
    );
    expect(buildShardPostgresPoolConfig("postgresql://u:p@127.0.0.1:5432/db").ssl).toBe(false);
    expect(
      buildShardPostgresPoolConfig("postgresql://u:p@db.example.com:5432/db?sslmode=verify-full")
        .ssl
    ).toEqual({ rejectUnauthorized: true });
    expect(
      buildShardPostgresPoolConfig("postgresql://u:p@db.example.com:5432/db?sslmode=require").ssl
    ).toEqual({ rejectUnauthorized: false });
  });

  it("verifies PostgreSQL shard_meta identity and fails closed on open circuit", async () => {
    const mismatchPool = new PostgresShardPool({
      endpoints: ["postgresql://u:p@127.0.0.1:15432/s0"],
      routingVersion: "v1",
      poolFactory: () =>
        makeFakePgPool(0, { shard_id: 3, family: "postgres", routing_version: "v1" }),
    });
    await expect(mismatchPool.initAll()).rejects.toBeInstanceOf(ShardIdentityMismatchError);

    const missingPool = new PostgresShardPool({
      endpoints: ["postgresql://u:p@127.0.0.1:15432/s0"],
      routingVersion: "v1",
      poolFactory: () => makeFakePgPool(0, { empty: true }),
    });
    await expect(missingPool.initAll()).rejects.toBeInstanceOf(ShardIdentityMismatchError);

    const badShard = makeFakePgPool(0);
    (badShard.query as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("conn lost"));
    const goodShard = makeFakePgPool(1);

    const pool = new PostgresShardPool({
      endpoints: [
        "postgresql://u:p@127.0.0.1:15432/s0",
        "postgresql://u:p@127.0.0.1:15433/s1",
      ],
      routingVersion: "v1",
      poolFactory: (_u, idx) => (idx === 0 ? badShard : goodShard),
    });
    await pool.initAll({ verifyShardMeta: false }).catch(() => undefined);
    // Manually initialize healthy path via non-failing pool check
    const s0 = makeFakePgPool(0);
    const s1 = makeFakePgPool(1);
    const failClosed = new PostgresShardPool({
      endpoints: [
        "postgresql://u:p@127.0.0.1:15432/s0",
        "postgresql://u:p@127.0.0.1:15433/s1",
      ],
      routingVersion: "v1",
      poolFactory: (_u, idx) => (idx === 0 ? s0 : s1),
    });
    await failClosed.initAll({ verifyShardMeta: true });
    (s0.query as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("boom"));

    for (let i = 0; i < 3; i++) {
      await expect(failClosed.executeOnShard(0, (p) => p.query("SELECT 1"))).rejects.toThrow(
        "boom"
      );
    }
    await expect(failClosed.executeOnShard(0, (p) => p.query("SELECT 1"))).rejects.toBeInstanceOf(
      ShardUnavailableError
    );
    // Shard 1 stays unaffected and does not receive Shard 0 calls
    const res = await failClosed.executeOnShard(1, (p) => p.query("SELECT 1"));
    expect(res.rows[0].ok).toBe(1);
    await failClosed.closeAll();
  });

  it("validates Option B MongoDB shard_meta and isolates Redis shard failures", async () => {
    const mongoMismatch = new MongoShardPool({
      endpoints: ["mongodb://127.0.0.1:27020/aloo_0"],
      routingVersion: "v1",
      clientFactory: () =>
        makeFakeMongoClient(0, {
          _id: "singleton",
          shard_id: 7,
          family: "mongo",
          routing_version: "v1",
        }),
    });
    await expect(mongoMismatch.initAll()).rejects.toBeInstanceOf(ShardIdentityMismatchError);

    const mongoOk = new MongoShardPool({
      endpoints: [
        "mongodb://127.0.0.1:27020/aloo_0",
        "mongodb://127.0.0.1:27021/aloo_1",
      ],
      routingVersion: "v1",
      clientFactory: (_u, idx) => makeFakeMongoClient(idx),
    });
    await mongoOk.initAll();
    await mongoOk.ensureIndexes(0);
    await mongoOk.closeAll();

    const r0 = makeFakeRedisClient();
    const r1 = makeFakeRedisClient();
    (r0.ping as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("redis0 down"));
    const redisPool = new RedisShardPool({
      endpoints: ["redis://127.0.0.1:16380", "redis://127.0.0.1:16381"],
      clientFactory: (_u, idx) => (idx === 0 ? r0 : r1),
    });
    const initResults = await redisPool.initAll();
    expect(initResults).toEqual([false, true]);
    expect(await redisPool.pingShard(1)).toBe(true);
    await redisPool.closeAll();
  });

  it("keeps legacy DatabaseManager inert and routes sharded requests deterministically", async () => {
    const pgFactory = vi.fn((_u: string, idx: number) => makeFakePgPool(idx));
    const mongoFactory = vi.fn((_u: string, idx: number) => makeFakeMongoClient(idx));
    const redisFactory = vi.fn(() => makeFakeRedisClient());

    const legacyMgr = new DatabaseManager(loadArchitectureConfig({}), {
      pgPoolFactory: pgFactory,
      mongoClientFactory: mongoFactory,
      redisClientFactory: redisFactory,
    });
    expect(await legacyMgr.init()).toEqual({ mode: "legacy", initialized: false });
    expect(pgFactory).not.toHaveBeenCalled();
    expect(mongoFactory).not.toHaveBeenCalled();
    expect(redisFactory).not.toHaveBeenCalled();

    const shardedMgr = new DatabaseManager(loadArchitectureConfig(makeShardedEnv()), {
      pgPoolFactory: pgFactory,
      mongoClientFactory: mongoFactory,
      redisClientFactory: redisFactory,
    });
    expect(await shardedMgr.init()).toEqual({ mode: "sharded_rw", initialized: true });
    expect(pgFactory).toHaveBeenCalledTimes(8);
    expect(mongoFactory).toHaveBeenCalledTimes(8);
    expect(redisFactory).toHaveBeenCalledTimes(8);

    const uk = userKey(999111);
    const pgShard = shardedMgr.postgres!.routeKey(uk);
    expect(shardedMgr.mongo!.routeKey(uk)).toBe(pgShard);
    expect(shardedMgr.redis!.routeKey(uk)).toBe(pgShard);
    expect(shardedMgr.postgres!.routeKey(groupKey(-100123))).toBeLessThan(8);
    expect(shardedMgr.postgres!.routeKey(campaignKey("camp_1"))).toBeLessThan(8);

    const health = shardedMgr.getHealthReport();
    expect(health.initialized).toBe(true);
    expect(health.postgres.shards).toHaveLength(8);
    expect(health.mongo.topology).toBe("option_b_independent_rs");
    expect(JSON.stringify(health)).not.toContain("pass");

    await shardedMgr.close();
  });

  it("renews worker lease only for active owner in both fallback and Redis eval modes", async () => {
    const key = `lease:renew:${Date.now()}`;
    expect(await acquireWorkerLease(key, "w1", 10)).toBe(true);
    expect(await renewWorkerLease(key, "w2", 60)).toBe(false);
    expect(await renewWorkerLease(key, "w1", 60)).toBe(true);
    await releaseWorkerLease(key, "w1");
    expect(await renewWorkerLease(key, "w1", 60)).toBe(false);

    const evalSpy = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    vi.spyOn(redisClientMod, "getRedisClient").mockReturnValue({ eval: evalSpy } as any);
    expect(await renewWorkerLease(key, "w1", 45)).toBe(true);
    expect(await renewWorkerLease(key, "w2", 45)).toBe(false);
    expect(evalSpy).toHaveBeenCalledTimes(2);
    expect(evalSpy.mock.calls[0][1]).toBe(1);
    expect(evalSpy.mock.calls[0][3]).toBe("w1");
    expect(evalSpy.mock.calls[0][4]).toBe("45");
  });
});
