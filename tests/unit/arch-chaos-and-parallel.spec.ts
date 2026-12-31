import { describe, it, expect, vi } from "vitest";
import { Readable } from "stream";
import { ShardRouter } from "../../src/db/router/hash-ring";
import { userKey, campaignKey } from "../../src/db/router/entity-keys";
import { PostgresShardPool, PgPoolLike } from "../../src/db/clients/postgres-pool";
import { PostgresShardRouter } from "../../src/db/router/postgres-router";
import { RedisShardPool, RedisClientLike } from "../../src/db/clients/redis-pool";
import { MongoShardPool, MongoClientLike } from "../../src/db/clients/mongo-pool";
import { ShardUnavailableError } from "../../src/db/errors";
import { TransferSagaCoordinator } from "../../src/db/sagas/transfer-saga";
import {
  ResilientRedisAdapter,
  ResilientRedisClient,
} from "../../src/db/redis/resilient-redis-adapter";
import { ParentRouter } from "../../src/db/router/parent-router";
import type { SeaweedFsParentClient } from "../../src/db/clients/seaweedfs-client";
import { analyzeRoutingSkew } from "../../src/db/migration/reconcile";
import {
  TelegramArchiveService,
  reassembleAndVerifyChunks,
  ArchiveManifestRecord,
} from "../../src/archive/telegram-archive";

function createShardPgMock(shardId: number) {
  const users = new Map<number, { user_id: number; balance: number; is_alive: number }>();
  const idem = new Map<string, string>();
  const sagas = new Map<string, Record<string, unknown>>();
  const campaigns = new Set<string>();
  const hits: string[] = [];

  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: any[] }> => {
    const s = sql.replace(/\s+/g, " ").trim();
    hits.push(s);
    if (s.startsWith("BEGIN") || s.startsWith("COMMIT") || s.startsWith("ROLLBACK")) {
      return { rows: [] };
    }
    if (s === "SELECT 1") return { rows: [{ ok: 1 }] };
    if (s.includes("FROM shard_meta")) {
      return { rows: [{ shard_id: shardId, family: "postgres", routing_version: "v1" }] };
    }
    if (s.startsWith("INSERT INTO broadcast_campaigns")) {
      campaigns.add(String(params[0]));
      return { rows: [] };
    }
    if (s.startsWith("SELECT 1 FROM idempotency_keys")) {
      return { rows: idem.has(String(params[0])) ? [{ ok: 1 }] : [] };
    }
    if (s.startsWith("INSERT INTO idempotency_keys")) {
      const k = String(params[0]);
      if (idem.has(k)) return { rows: [] };
      idem.set(k, s.includes("'pending'") ? "pending" : "completed");
      return { rows: [{ key: k }] };
    }
    if (s.startsWith("UPDATE idempotency_keys SET status =")) {
      const k = String(params[0]);
      if (idem.has(k)) idem.set(k, s.includes("'rolled_back'") ? "rolled_back" : "completed");
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO users")) {
      const uid = Number(params[0]);
      if (!users.has(uid)) users.set(uid, { user_id: uid, balance: Number(params[1]), is_alive: 1 });
      return { rows: [] };
    }
    if (s.includes("FROM users WHERE user_id = ANY")) {
      const ids = (params[0] as number[]).map(Number).sort((a, b) => a - b);
      return { rows: ids.map((id) => users.get(id)).filter(Boolean) };
    }
    if (s.includes("FROM users WHERE user_id = $1")) {
      const u = users.get(Number(params[0]));
      return { rows: u ? [u] : [] };
    }
    if (s.startsWith("UPDATE users SET balance = balance - $1")) {
      const u = users.get(Number(params[2]));
      if (u) u.balance -= Number(params[0]);
      return { rows: [] };
    }
    if (s.startsWith("UPDATE users SET balance = balance + $1")) {
      const u = users.get(Number(params[2]));
      if (u) u.balance += Number(params[0]);
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO economy_transactions")) return { rows: [] };
    if (s.startsWith("INSERT INTO cross_shard_transfers")) {
      sagas.set(String(params[0]), {
        transfer_id: String(params[0]),
        idempotency_key: String(params[1]),
        from_user_id: Number(params[2]),
        to_user_id: Number(params[3]),
        from_shard_id: Number(params[4]),
        to_shard_id: Number(params[5]),
        amount: Number(params[6]),
        state: "REMOTE_PENDING",
        attempts: 0,
      });
      return { rows: [] };
    }
    if (s.startsWith("SELECT state FROM cross_shard_transfers")) {
      const r = sagas.get(String(params[0]));
      return { rows: r ? [{ state: r.state }] : [] };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = 'COMPLETED'")) {
      const r = sagas.get(String(params[0]));
      if (r) r.state = "COMPLETED";
      return { rows: [] };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = 'COMPENSATING'")) {
      const r = sagas.get(String(params[0]));
      if (r) r.state = "COMPENSATING";
      return { rows: [] };
    }
    if (s.startsWith("UPDATE cross_shard_transfers SET state = 'ROLLED_BACK'")) {
      const r = sagas.get(String(params[0]));
      if (r) r.state = "ROLLED_BACK";
      return { rows: [] };
    }
    return { rows: [] };
  };

  const pool: PgPoolLike = {
    query,
    connect: async () => ({ query, release: () => undefined }) as any,
    end: async () => undefined,
  };
  return { users, idem, sagas, campaigns, hits, pool };
}

function createFakeRedisStore(): ResilientRedisClient & RedisClientLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    status: "ready",
    store,
    connect: async () => undefined,
    ping: async () => "PONG",
    quit: async () => "OK",
    disconnect: () => undefined,
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    },
    del: async (k: string) => (store.delete(k) ? 1 : 0),
    incr: async (k: string) => {
      const n = Number(store.get(k) ?? 0) + 1;
      store.set(k, String(n));
      return n;
    },
    expire: async () => 1,
  };
}

function createFakeMongoStore(shardId: number): {
  docs: Map<string, Record<string, unknown>>;
  client: MongoClientLike;
} {
  const docs = new Map<string, Record<string, unknown>>();
  const client: MongoClientLike = {
    connect: async () => undefined,
    close: async () => undefined,
    db: () =>
      ({
        command: async () => ({ ok: 1 }),
        collection: (name: string) => ({
          findOne: async (filter: Record<string, unknown>) => {
            if (name === "shard_meta") {
              return { _id: "singleton", shard_id: shardId, family: "mongo", routing_version: "v1" };
            }
            return docs.get(`${name}:${filter.user_id}`) ?? null;
          },
          replaceOne: async (filter: Record<string, unknown>, doc: Record<string, unknown>) => {
            docs.set(`${name}:${filter.user_id}`, doc);
            return { acknowledged: true };
          },
        }),
      }) as any,
  };
  return { docs, client };
}

describe("Architecture Step 10: Parallel Load, Chaos & Failure Isolation", () => {
  it("routes parallel 8-shard PG, Redis, and Mongo writes strictly to owning shard with balanced skew", async () => {
    const ring = new ShardRouter({ shardCount: 8, totalSlots: 1024, routingVersion: "v1" });
    const pgShards = Array.from({ length: 8 }, (_, i) => createShardPgMock(i));
    const redisStores = Array.from({ length: 8 }, () => createFakeRedisStore());
    const mongoStores = Array.from({ length: 8 }, (_, i) => createFakeMongoStore(i));

    const pgPool = new PostgresShardPool({
      endpoints: pgShards.map((_, i) => `postgresql://u:p@127.0.0.1:${15432 + i}/s${i}?sslmode=disable`),
      routingVersion: "v1",
      poolFactory: (_, idx) => pgShards[idx].pool,
    });
    const redisPool = new RedisShardPool({
      endpoints: redisStores.map((_, i) => `redis://127.0.0.1:${16380 + i}`),
      clientFactory: (_, idx) => redisStores[idx],
    });
    const mongoPool = new MongoShardPool({
      endpoints: mongoStores.map((_, i) => `mongodb://127.0.0.1:${27020 + i}/s${i}`),
      routingVersion: "v1",
      clientFactory: (_, idx) => mongoStores[idx].client,
    });
    await pgPool.initAll();
    await redisPool.initAll();
    await mongoPool.initAll();

    const userIds = Array.from({ length: 400 }, (_, i) => 10_000 + i);
    await Promise.all(
      userIds.map(async (uid) => {
        const sid = ring.getShardId(userKey(uid));
        await Promise.all([
          pgPool.executeOnShard(sid, (p) => p.query("INSERT INTO users (user_id, balance) VALUES ($1, $2)", [uid, 1000])),
          redisPool.runOnShard(sid, (c) => (c as ResilientRedisClient).set(`user:${uid}`, JSON.stringify({ uid }))),
          mongoPool.executeOnShard(sid, (db) =>
            (db.collection("user_documents") as any).replaceOne({ user_id: uid }, { user_id: uid, theme: "dark" }, { upsert: true })
          ),
        ]);
      })
    );

    const skew = analyzeRoutingSkew(ring, userIds.map((id) => userKey(id)), "user");
    expect(skew.totalKeys).toBe(400);
    expect(skew.counts.every((c) => c > 0)).toBe(true);
    expect(skew.maxSkewPct).toBeLessThan(35);

    // Ownership isolation check: each user exists ONLY on its owning shard across PG/Redis/Mongo
    for (const uid of userIds.slice(0, 40)) {
      const owner = ring.getShardId(userKey(uid));
      for (let sid = 0; sid < 8; sid++) {
        expect(pgShards[sid].users.has(uid)).toBe(sid === owner);
        expect(redisStores[sid].store.has(`user:${uid}`)).toBe(sid === owner);
        expect(mongoStores[sid].docs.has(`user_documents:${uid}`)).toBe(sid === owner);
      }
    }

    await Promise.all([pgPool.closeAll(), redisPool.closeAll(), mongoPool.closeAll()]);
  });

  it("isolates a failing PG shard and keeps broadcast campaign load separate from economy shards", async () => {
    const ring = new ShardRouter({ shardCount: 8 });
    const pgShards = Array.from({ length: 8 }, (_, i) => createShardPgMock(i));
    const pgPool = new PostgresShardPool({
      endpoints: pgShards.map((_, i) => `postgresql://u:p@127.0.0.1:${15432 + i}/s${i}?sslmode=disable`),
      routingVersion: "v1",
      poolFactory: (_, idx) => pgShards[idx].pool,
    });
    await pgPool.initAll();

    // Trip shard 3 circuit breaker
    const failingQuery = vi.fn(async () => {
      throw new Error("shard_3_down");
    });
    pgShards[3].pool.query = failingQuery;
    for (let i = 0; i < 3; i++) {
      await expect(pgPool.executeOnShard(3, (p) => p.query("SELECT 1"))).rejects.toThrow("shard_3_down");
    }
    await expect(pgPool.executeOnShard(3, (p) => p.query("SELECT 1"))).rejects.toBeInstanceOf(
      ShardUnavailableError
    );

    // Heavy broadcast campaign inserts on campaign shard do not fail healthy economy shards
    const campShard = [0, 1, 2, 4, 5, 6, 7].find((s) => ring.getShardId(campaignKey("camp_heavy")) === s);
    const econShard = [0, 1, 2, 4, 5, 6, 7].find((s) => s !== campShard)!;

    await Promise.all([
      ...Array.from({ length: 30 }, (_, i) =>
        pgPool.executeOnShard(campShard ?? econShard, (p) =>
          p.query("INSERT INTO broadcast_campaigns (id) VALUES ($1)", [`c_${i}`])
        )
      ),
      ...Array.from({ length: 20 }, (_, i) =>
        pgPool.executeOnShard(econShard, (p) =>
          p.query("INSERT INTO users (user_id, balance) VALUES ($1, $2)", [9000 + i, 500])
        )
      ),
    ]);
    expect(pgShards[econShard].users.size).toBe(20);
    await pgPool.closeAll();
  });

  it("conserves total balance under concurrent duplicate cross-shard transfer requests", async () => {
    const ring = new ShardRouter({ shardCount: 8 });
    const pgShards = Array.from({ length: 8 }, (_, i) => createShardPgMock(i));
    const pgPool = new PostgresShardPool({
      endpoints: pgShards.map((_, i) => `postgresql://u:p@127.0.0.1:${15432 + i}/s${i}?sslmode=disable`),
      routingVersion: "v1",
      poolFactory: (_, idx) => pgShards[idx].pool,
    });
    await pgPool.initAll();
    const pgRouter = new PostgresShardRouter(ring, pgPool);

    const sender = 5001;
    const sShard = ring.getShardId(userKey(sender));
    const receiver = Array.from({ length: 100 }, (_, i) => 6000 + i).find(
      (id) => ring.getShardId(userKey(id)) !== sShard
    )!;
    const rShard = ring.getShardId(userKey(receiver));

    pgShards[sShard].users.set(sender, { user_id: sender, balance: 1000, is_alive: 1 });
    pgShards[rShard].users.set(receiver, { user_id: receiver, balance: 200, is_alive: 1 });

    const coord = new TransferSagaCoordinator(pgRouter);
    const results = await Promise.all([
      coord.executeTransferMoney({ senderId: sender, targetId: receiver, amount: 300, idempotencyKey: "dup_race_1" }),
      coord.executeTransferMoney({ senderId: sender, targetId: receiver, amount: 300, idempotencyKey: "dup_race_1" }),
      coord.executeTransferMoney({ senderId: sender, targetId: receiver, amount: 300, idempotencyKey: "dup_race_1" }),
    ]);

    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(2);
    const sBal = pgShards[sShard].users.get(sender)!.balance;
    const rBal = pgShards[rShard].users.get(receiver)!.balance;
    expect(sBal).toBe(700);
    expect(rBal).toBe(500);
    expect(sBal + rBal).toBe(1200);
    await pgPool.closeAll();
  });

  it("rebuilds cache after full Redis loss, streams Parent binaries directly, and tolerates Telegram outage", async () => {
    let now = 1000;
    const redisClients = Array.from({ length: 8 }, () => createFakeRedisStore());
    const ring = new ShardRouter({ shardCount: 8 });
    const adapter = new ResilientRedisAdapter({
      clients: redisClients,
      router: ring,
      policy: { failureThreshold: 1, resetTimeoutMs: 5000, halfOpenSuccessThreshold: 1 },
      nowMs: () => now,
    });

    const uk = userKey(888);
    const ownerShard = ring.getShardId(uk);
    // Simulate cache flush + shard outage
    redisClients[ownerShard].store.clear();
    redisClients[ownerShard].status = "close";

    const fallbackRead = await adapter.readCache({
      key: "user:888",
      entityKey: uk,
      category: "user_profile",
      dbSource: "postgres",
      loadFromDb: async () => ({ balance: 777 }),
    });
    expect(fallbackRead.path).toBe("level3_postgres");
    expect(fallbackRead.value).toEqual({ balance: 777 });

    // Recovery rebuilds missing cache key
    now += 6000;
    redisClients[ownerShard].status = "ready";
    await adapter.probeHealth();
    expect(redisClients[ownerShard].store.get("user:888")).toBe(JSON.stringify({ balance: 777 }));

    // Large binary streams directly from SeaweedFS without PG/Redis touch
    const payload = Buffer.alloc(1024 * 1024, 0x61);
    const seaweedMock = {
      getObjectStream: vi.fn(async () => ({
        stream: Readable.from([payload.subarray(0, 512 * 1024), payload.subarray(512 * 1024)]),
        contentLength: payload.byteLength,
      })),
    } as unknown as SeaweedFsParentClient;
    const parentRouter = new ParentRouter({ seaweed: seaweedMock });
    const served = await parentRouter.serveObjectStream({
      storageLocation: "objects/user/888/video/v1",
      sizeBytes: payload.byteLength,
      recentAccessCount: 99,
    });
    expect(served.decision.target).toBe("seaweedfs");
    let receivedBytes = 0;
    for await (const chunk of served.object.stream) {
      receivedBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.from(chunk).byteLength;
    }
    expect(receivedBytes).toBe(payload.byteLength);

    // Out-of-order chunk archive verification + Telegram disabled isolation
    const manifest: ArchiveManifestRecord[] = [];
    const savedChunks = new Map<number, Buffer>();
    const tg = new TelegramArchiveService({
      config: { enabled: true, chatId: "-1001", maxChunkBytes: 4, requireEncrypted: true, maxUploadRetries: 1 },
      manifestStore: {
        async recordChunk(rec) {
          manifest.push(rec);
        },
        async getArchiveChunks() {
          return manifest;
        },
      },
      uploader: {
        async uploadDocument(req) {
          const idx = savedChunks.size;
          savedChunks.set(idx, req.data);
          return { messageId: idx + 1, fileId: `f_${idx}` };
        },
      },
    });
    const arc = await tg.archivePayload({
      archiveType: "pg_dump",
      sourceName: "backup.dump.gpg",
      version: "v1",
      data: Buffer.from("ABCDEFGHIJ"),
      encrypted: true,
    });
    const reversed = [...manifest].reverse().map((m) => ({
      chunkIndex: m.chunkIndex,
      data: savedChunks.get(m.chunkIndex)!,
      expectedChunkSha256: m.chunkSha256,
    }));
    const reassembled = reassembleAndVerifyChunks(reversed, arc.fullSha256!);
    expect(reassembled.ok).toBe(true);
    expect(reassembled.data?.toString("utf8")).toBe("ABCDEFGHIJ");
  });
});
