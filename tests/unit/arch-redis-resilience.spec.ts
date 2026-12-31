import { describe, it, expect, vi } from "vitest";
import {
  ResilientRedisAdapter,
  ResilientRedisClient,
} from "../../src/db/redis/resilient-redis-adapter";
import {
  checkQuotaScopeAdvisory,
  clampTtlSeconds,
} from "../../src/db/redis/policy";
import {
  classifyRedisError,
  parseRedisMemoryInfo,
} from "../../src/db/redis/failure-detector";
import { BoundedMemoryFallback, FallbackBackpressureError } from "../../src/db/redis/fallback-store";
import { ShardRouter } from "../../src/db/router/hash-ring";
import { userKey, leaderboardKey } from "../../src/db/router/entity-keys";

function makeFakeRedis(): ResilientRedisClient & {
  store: Map<string, string>;
  ttls: Map<string, number>;
  failWith: Error | null;
} {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  let failWith: Error | null = null;

  const client: ResilientRedisClient & {
    store: Map<string, string>;
    ttls: Map<string, number>;
    failWith: Error | null;
  } = {
    status: "ready",
    store,
    ttls,
    get failWith() {
      return failWith;
    },
    set failWith(v: Error | null) {
      failWith = v;
    },
    ping: vi.fn(async () => {
      if (failWith) throw failWith;
      return "PONG";
    }),
    get: vi.fn(async (key: string) => {
      if (failWith) throw failWith;
      return store.get(key) ?? null;
    }),
    set: vi.fn(async (key: string, value: string, ...args: (string | number)[]) => {
      if (failWith) throw failWith;
      if (args.includes("NX") && store.has(key)) return null;
      store.set(key, value);
      const exIdx = args.indexOf("EX");
      if (exIdx >= 0 && typeof args[exIdx + 1] === "number") {
        ttls.set(key, args[exIdx + 1] as number);
      }
      return "OK";
    }),
    del: vi.fn(async (key: string) => {
      if (failWith) throw failWith;
      return store.delete(key) ? 1 : 0;
    }),
    incr: vi.fn(async (key: string) => {
      if (failWith) throw failWith;
      const next = Number(store.get(key) ?? 0) + 1;
      store.set(key, String(next));
      return next;
    }),
    expire: vi.fn(async (key: string, sec: number) => {
      if (failWith) throw failWith;
      ttls.set(key, sec);
      return 1;
    }),
    eval: vi.fn(async (script: string, _numKeys: number, ...args: (string | number)[]) => {
      if (failWith) throw failWith;
      const key = String(args[0]);
      if (script.includes('redis.call("INCR"')) {
        const next = Number(store.get(key) ?? 0) + 1;
        store.set(key, String(next));
        if (next === 1) ttls.set(key, Number(args[1]));
        return next;
      }
      if (script.includes("EXPIRE")) {
        if (store.get(key) === String(args[1])) {
          ttls.set(key, Number(args[2]));
          return 1;
        }
        return 0;
      }
      if (script.includes("DEL")) {
        if (store.get(key) === String(args[1])) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      return 0;
    }),
    info: vi.fn(async () => "used_memory:100\r\nmaxmemory:1000\r\nevicted_keys:0\r\n"),
  };

  return client;
}

describe("Redis Workload Policy, Failover, Fallback & Auto-Recovery", () => {
  it("classifies errors, memory pressure, TTL caps, and quota-scope advisories", () => {
    expect(classifyRedisError(new Error("ERR max requests limit exceeded"))).toBe("rate_limit");
    expect(classifyRedisError(new Error("OOM command not allowed"))).toBe("memory_exhausted");
    expect(classifyRedisError(new Error("Connection is closed."))).toBe("connection");
    expect(classifyRedisError(new Error("Redis operation timed out"))).toBe("timeout");
    expect(classifyRedisError(new Error("ERR max number of clients reached"))).toBe("pool_exhausted");
    expect(parseRedisMemoryInfo("used_memory:960\nmaxmemory:1000\nevicted_keys:55\n")).toEqual({
      usedMemoryBytes: 960,
      maxMemoryBytes: 1000,
      evictedKeys: 55,
    });
    expect(clampTtlSeconds("economy_balance", 9999)).toBe(60);
    expect(checkQuotaScopeAdvisory("per_account", 8)).toContain("does not automatically multiply");
    expect(checkQuotaScopeAdvisory("per_instance", 8)).toBeNull();
  });

  it("Scenario 1 & 12: opens immediately on single-shard rate limit and avoids retry storms", async () => {
    let now = 1_000;
    const clients = Array.from({ length: 8 }, () => makeFakeRedis());
    const router = new ShardRouter({ shardCount: 8 });
    const adapter = new ResilientRedisAdapter({
      clients,
      router,
      policy: { providerQuotaScope: "per_account", rateLimitCooldownMs: 60_000 },
      nowMs: () => now,
    });

    const target = userKey(1001);
    const sId = router.getShardId(target);
    clients[sId].failWith = new Error("ERR max requests limit exceeded");

    const r1 = await adapter.readCache({
      key: "user:1001",
      entityKey: target,
      category: "user_profile",
      dbSource: "postgres",
      loadFromDb: async () => ({ balance: 500 }),
    });
    expect(r1.path).toBe("level3_postgres");
    expect(adapter.getMetricsSnapshot().shards[sId].circuit.state).toBe("OPEN");
    const callsAfterTrip = (clients[sId].get as ReturnType<typeof vi.fn>).mock.calls.length;

    // Subsequent calls while OPEN do not touch the rate-limited shard (no retry storm)
    for (let i = 0; i < 5; i++) {
      await adapter.readCache({
        key: "user:1001",
        entityKey: target,
        category: "user_profile",
        dbSource: "postgres",
        loadFromDb: async () => ({ balance: 500 }),
      });
    }
    expect((clients[sId].get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterTrip);

    // Other healthy shards still serve Level 1 normally
    const otherUser = Array.from({ length: 50 }, (_, i) => userKey(2000 + i)).find(
      (k) => router.getShardId(k) !== sId
    )!;
    await adapter.writeCache({
      key: "user:other",
      entityKey: otherUser,
      category: "user_profile",
      value: { ok: true },
    });
    const healthyRead = await adapter.readCache({
      key: "user:other",
      entityKey: otherUser,
      category: "user_profile",
    });
    expect(healthyRead.path).toBe("level1_primary_redis");
    expect(healthyRead.hit).toBe(true);
  });

  it("Scenario 2 & Level 2 safety: multi-shard failure uses Level 2 only for safe categories", async () => {
    const clients = Array.from({ length: 8 }, () => makeFakeRedis());
    const router = new ShardRouter({ shardCount: 8 });
    const adapter = new ResilientRedisAdapter({
      clients,
      router,
      policy: { failureThreshold: 1 },
    });

    const lbKey = leaderboardKey("global_bal");
    const lbShard = router.getShardId(lbKey);
    const altShard = (lbShard + 1) % 8;
    // Seed alternate healthy shard with reconstructable leaderboard snapshot
    clients[altShard].store.set("lb:global_bal", JSON.stringify([{ userId: 1, bal: 999 }]));
    // Fail primary + another shard
    clients[lbShard].failWith = new Error("ECONNREFUSED");
    clients[(lbShard + 2) % 8].failWith = new Error("ECONNREFUSED");

    const lbRes = await adapter.readCache({
      key: "lb:global_bal",
      entityKey: lbKey,
      category: "leaderboard",
      loadFromDb: async () => [{ userId: 2, bal: 100 }],
    });
    expect(lbRes.path).toBe("level2_healthy_redis");
    expect(lbRes.shardId).toBe(altShard);

    // Unsafe category (user_profile) must NEVER redirect to another shard's data
    const uk = userKey(777);
    const uShard = router.getShardId(uk);
    const uAlt = (uShard + 1) % 8;
    clients[uShard].failWith = new Error("ECONNREFUSED");
    clients[uAlt].store.set("user:777", JSON.stringify({ poisoned: true }));
    const uRes = await adapter.readCache({
      key: "user:777",
      entityKey: uk,
      category: "user_profile",
      dbSource: "postgres",
      loadFromDb: async () => ({ real: true }),
    });
    expect(uRes.path).toBe("level3_postgres");
    expect(uRes.value).toEqual({ real: true });
  });

  it("Scenario 3, 4, 5 & 10: all 8 shards down -> PG/Mongo fallbacks work, rate limit holds, locks fail closed", async () => {
    const clients = Array.from({ length: 8 }, () => makeFakeRedis());
    clients.forEach((c) => {
      c.failWith = new Error("Connection is closed.");
    });
    const adapter = new ResilientRedisAdapter({
      clients,
      policy: { failureThreshold: 1 },
    });

    const pgRes = await adapter.readCache({
      key: "bal:10",
      entityKey: userKey(10),
      category: "economy_balance",
      dbSource: "postgres",
      loadFromDb: async () => ({ balance: 1500 }),
    });
    expect(pgRes.path).toBe("level3_postgres");
    expect(pgRes.value).toEqual({ balance: 1500 });

    const mongoRes = await adapter.readCache({
      key: "doc:10",
      entityKey: userKey(10),
      category: "market_metadata",
      dbSource: "mongo",
      loadFromDb: async () => ({ title: "Rose" }),
    });
    expect(mongoRes.path).toBe("level3_mongo");
    expect(mongoRes.value).toEqual({ title: "Rose" });

    // Rate limiting must remain active via bounded local limiter
    const rl1 = await adapter.checkRateLimit({
      key: "rl:10",
      entityKey: userKey(10),
      maxRequests: 2,
      windowSeconds: 10,
    });
    const rl2 = await adapter.checkRateLimit({
      key: "rl:10",
      entityKey: userKey(10),
      maxRequests: 2,
      windowSeconds: 10,
    });
    const rl3 = await adapter.checkRateLimit({
      key: "rl:10",
      entityKey: userKey(10),
      maxRequests: 2,
      windowSeconds: 10,
    });
    expect(rl1.path).toBe("level4_rate_limiter");
    expect([rl1.allowed, rl2.allowed, rl3.allowed]).toEqual([true, true, false]);

    // Distributed lock must NEVER pretend to succeed when Redis is down
    const lock = await adapter.acquireDistributedLock({
      key: "lock:economy:10",
      entityKey: userKey(10),
      ownerId: "worker_a",
      ttlSeconds: 30,
    });
    expect(lock).toMatchObject({
      acquired: false,
      degraded: true,
      path: "fail_closed_lock",
    });

    const prom = adapter.formatPrometheusMetrics();
    expect(prom).toContain("aloo_redis_fallback_path_total{path=\"level3_postgres\"} 1");
    expect(prom).toContain("aloo_redis_fallback_path_total{path=\"level3_mongo\"} 1");
    expect(prom).toContain("aloo_redis_fallback_path_total{path=\"fail_closed_lock\"} 1");
  });

  it("Scenario 6: preserves temporary session state via persistent fallback when continuity is required", async () => {
    const clients = Array.from({ length: 8 }, () => makeFakeRedis());
    clients.forEach((c) => {
      c.failWith = new Error("ECONNRESET");
    });
    const adapter = new ResilientRedisAdapter({ clients, policy: { failureThreshold: 1 } });

    const persistentStore = new Map<string, { step: string }>();
    const saved = await adapter.writeSession({
      key: "sess:wizard:1",
      entityKey: userKey(1),
      value: { step: "confirm" },
      saveToPersistent: async (val) => {
        persistentStore.set("sess:wizard:1", val);
      },
    });
    expect(saved.path).toBe("session_persistent_fallback");
    const loaded = await adapter.readSession<{ step: string }>({
      key: "sess:wizard:1",
      entityKey: userKey(1),
      loadFromPersistent: async () => persistentStore.get("sess:wizard:1") ?? null,
    });
    expect(loaded.path).toBe("session_persistent_fallback");
    expect(loaded.value).toEqual({ step: "confirm" });
  });

  it("Scenario 7 & 11: recovers automatically after prolonged outage, ramps traffic, and rebuilds cache", async () => {
    let now = 0;
    const clients = Array.from({ length: 8 }, () => makeFakeRedis());
    const router = new ShardRouter({ shardCount: 8 });
    const adapter = new ResilientRedisAdapter({
      clients,
      router,
      policy: {
        failureThreshold: 1,
        resetTimeoutMs: 10_000,
        halfOpenSuccessThreshold: 2,
        rampStepsPct: [25, 50, 100],
        rampStepSuccesses: 1,
      },
      nowMs: () => now,
    });

    const uk = userKey(321);
    const sId = router.getShardId(uk);
    clients[sId].failWith = new Error("ECONNREFUSED");

    // Outage serves via PG and queues async cache rebuild
    const res = await adapter.readCache({
      key: "user:321",
      entityKey: uk,
      category: "user_profile",
      dbSource: "postgres",
      loadFromDb: async () => ({ balance: 42 }),
    });
    expect(res.path).toBe("level3_postgres");
    expect(adapter.getMetricsSnapshot().rebuild.pending).toBe(1);

    // Prolonged outage ends
    now += 60_000;
    clients[sId].failWith = null;

    // Probe 1 stays HALF_OPEN, Probe 2 closes circuit and measures recovery time
    const p1 = await adapter.probeHealth();
    expect(p1.recoveredShards).toEqual([]);
    expect(adapter.getMetricsSnapshot().shards[sId].circuit.state).toBe("HALF_OPEN");

    const p2 = await adapter.probeHealth();
    expect(p2.recoveredShards).toEqual([sId]);
    const snapAfter = adapter.getMetricsSnapshot().shards[sId];
    expect(snapAfter.circuit.state).toBe("CLOSED");
    expect(snapAfter.circuit.lastRecoveryDurationMs).toBe(60_000);
    expect(snapAfter.circuit.rampPct).toBeLessThanOrEqual(50);

    // Queued key was rebuilt into recovered Redis shard
    expect(clients[sId].store.get("user:321")).toBe(JSON.stringify({ balance: 42 }));
    expect(adapter.getMetricsSnapshot().rebuild.completed).toBe(1);

    // Continued healthy traffic ramps back up to 100%
    await adapter.probeHealth();
    await adapter.writeCache({ key: "u:warm", entityKey: uk, category: "user_profile", value: { ok: 1 } });
    await adapter.writeCache({ key: "u:warm2", entityKey: uk, category: "user_profile", value: { ok: 2 } });
    expect(adapter.getMetricsSnapshot().shards[sId].circuit.rampPct).toBe(100);
  });

  it("Scenario 8: cleans expired fallback entries and enforces bounded memory limits", () => {
    let now = 1_000;
    const mem = new BoundedMemoryFallback({ maxEntries: 3, maxBytes: 1024, nowMs: () => now });
    expect(mem.set("k1", JSON.stringify({ v: 1 }), 5, "user_profile")).toBe(true);
    expect(mem.set("k2", JSON.stringify({ v: 2 }), 30, "user_profile")).toBe(true);
    expect(mem.set("k3", JSON.stringify({ v: 3 }), 30, "user_profile")).toBe(true);
    // Adding k4 evicts oldest (k1)
    expect(mem.set("k4", JSON.stringify({ v: 4 }), 30, "user_profile")).toBe(true);
    expect(mem.get("k1")).toBeNull();
    expect(mem.getStats().evictions).toBe(1);

    now += 31_000;
    expect(mem.cleanupExpired(10)).toBe(3);
    expect(mem.getStats().entries).toBe(0);
    expect(mem.getStats().bytes).toBe(0);
  });

  it("Scenario 9: deduplicates concurrent DB fallbacks and enforces backpressure limits", async () => {
    const clients = Array.from({ length: 8 }, () => makeFakeRedis());
    clients.forEach((c) => {
      c.failWith = new Error("ECONNREFUSED");
    });
    const adapter = new ResilientRedisAdapter({
      clients,
      policy: {
        failureThreshold: 1,
        dbFallbackMaxConcurrency: 1,
        dbFallbackMaxQueue: 1,
      },
    });

    // Singleflight deduplication: 5 concurrent reads of the same key trigger 1 DB query
    let dbCalls = 0;
    const sameReads = await Promise.all(
      Array.from({ length: 5 }, () =>
        adapter.readCache({
          key: "hot:1",
          entityKey: userKey(1),
          category: "user_profile",
          dbSource: "postgres",
          loadFromDb: async () => {
            dbCalls += 1;
            await new Promise((r) => setTimeout(r, 40));
            return { ok: true };
          },
        })
      )
    );
    expect(dbCalls).toBe(1);
    expect(sameReads.every((r) => r.value?.ok === true)).toBe(true);
    expect(adapter.getMetricsSnapshot().dbFallback.postgres.deduped).toBe(4);

    // Backpressure: 3 distinct slow keys exceed maxConcurrency(1) + maxQueue(1)
    const slowLoad = async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true };
    };
    const bp = await Promise.allSettled([
      adapter.readCache({ key: "d:1", entityKey: userKey(1), category: "user_profile", loadFromDb: slowLoad }),
      adapter.readCache({ key: "d:2", entityKey: userKey(2), category: "user_profile", loadFromDb: slowLoad }),
      adapter.readCache({ key: "d:3", entityKey: userKey(3), category: "user_profile", loadFromDb: slowLoad }),
    ]);
    expect(
      bp.some((r) => r.status === "rejected" && r.reason instanceof FallbackBackpressureError)
    ).toBe(true);
  });
});
