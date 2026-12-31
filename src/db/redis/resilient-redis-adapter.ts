import { ShardRouter, EntityKey } from "../router/hash-ring";
import { logger } from "../../observability/logger";
import {
  CACHE_CATEGORY_POLICIES,
  CacheCategory,
  DEFAULT_REDIS_WORKLOAD_POLICY,
  RedisWorkloadPolicy,
  checkQuotaScopeAdvisory,
  clampTtlSeconds,
} from "./policy";
import {
  RedisShardCircuitBreaker,
  RedisCircuitSnapshot,
  classifyRedisError,
  parseRedisMemoryInfo,
} from "./failure-detector";
import {
  BoundedMemoryFallback,
  BoundedFallbackRateLimiter,
  DbFallbackProtector,
  DbFallbackSource,
} from "./fallback-store";

export interface ResilientRedisClient {
  status: string;
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  del(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  eval?(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  info?(section?: string): Promise<string>;
}

export type FallbackPath =
  | "level1_primary_redis"
  | "level2_healthy_redis"
  | "level3_postgres"
  | "level3_mongo"
  | "level4_memory"
  | "level4_rate_limiter"
  | "write_skipped"
  | "fail_closed_lock"
  | "session_persistent_fallback";

export interface ShardMetrics {
  shardId: number;
  requests: number;
  hits: number;
  misses: number;
  writes: number;
  writesSkipped: number;
  errors: number;
  rateLimitErrors: number;
  timeouts: number;
  latencyWarnings: number;
  memoryPressureEvents: number;
  evictionsObserved: number;
  lastLatencyMs: number;
  lastEvictedKeysTotal: number;
  circuit: RedisCircuitSnapshot;
}

interface RebuildTask {
  shardId: number;
  key: string;
  category: CacheCategory;
  serialized: string;
  ttlSec: number;
}

const RATE_LIMIT_LUA = `
local c = redis.call("INCR", KEYS[1])
if c == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
return c
`;

const RENEW_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

export class ResilientRedisAdapter {
  public readonly router: ShardRouter;
  public readonly policy: RedisWorkloadPolicy;
  public readonly quotaScopeAdvisory: string | null;
  private readonly clients: Array<ResilientRedisClient | null>;
  private readonly breakers: RedisShardCircuitBreaker[];
  private readonly metrics: Array<Omit<ShardMetrics, "circuit">>;
  private readonly fallbackCache: BoundedMemoryFallback;
  private readonly fallbackRateLimiter: BoundedFallbackRateLimiter;
  private readonly dbProtector: DbFallbackProtector;
  private readonly rebuildQueue: RebuildTask[] = [];
  private readonly rebuildKeys = new Set<string>();
  private readonly rebuildStats = { completed: 0, dropped: 0, failed: 0 };
  private readonly pathCounts: Record<FallbackPath, number> = {
    level1_primary_redis: 0,
    level2_healthy_redis: 0,
    level3_postgres: 0,
    level3_mongo: 0,
    level4_memory: 0,
    level4_rate_limiter: 0,
    write_skipped: 0,
    fail_closed_lock: 0,
    session_persistent_fallback: 0,
  };
  private readonly nowMs: () => number;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(params: {
    clients: Array<ResilientRedisClient | null>;
    router?: ShardRouter;
    policy?: Partial<RedisWorkloadPolicy>;
    nowMs?: () => number;
  }) {
    if (params.clients.length === 0) {
      throw new Error("ResilientRedisAdapter requires at least one shard slot.");
    }
    this.clients = [...params.clients];
    this.policy = { ...DEFAULT_REDIS_WORKLOAD_POLICY, ...params.policy };
    this.nowMs = params.nowMs ?? (() => Date.now());
    this.router =
      params.router ??
      new ShardRouter({
        shardCount: this.clients.length,
        totalSlots: 1024,
        routingVersion: "v1",
      });

    if (this.router.shardCount !== this.clients.length) {
      throw new Error(
        `Router shardCount=${this.router.shardCount} must match clients length=${this.clients.length}`
      );
    }

    this.quotaScopeAdvisory = checkQuotaScopeAdvisory(
      this.policy.providerQuotaScope,
      this.clients.length
    );
    if (this.quotaScopeAdvisory) {
      logger.warn("redis_quota_scope_advisory", {
        scope: this.policy.providerQuotaScope,
        shardCount: this.clients.length,
      });
    }

    this.breakers = this.clients.map(
      (_c, shardId) =>
        new RedisShardCircuitBreaker({
          name: `redis_shard_${shardId}`,
          failureThreshold: this.policy.failureThreshold,
          resetTimeoutMs: this.policy.resetTimeoutMs,
          rateLimitCooldownMs: this.policy.rateLimitCooldownMs,
          halfOpenSuccessThreshold: this.policy.halfOpenSuccessThreshold,
          maxHalfOpenProbes: this.policy.maxHalfOpenProbes,
          rampStepsPct: this.policy.rampStepsPct,
          rampStepSuccesses: this.policy.rampStepSuccesses,
          nowMs: this.nowMs,
        })
    );

    this.metrics = this.clients.map((_c, shardId) => ({
      shardId,
      requests: 0,
      hits: 0,
      misses: 0,
      writes: 0,
      writesSkipped: 0,
      errors: 0,
      rateLimitErrors: 0,
      timeouts: 0,
      latencyWarnings: 0,
      memoryPressureEvents: 0,
      evictionsObserved: 0,
      lastLatencyMs: 0,
      lastEvictedKeysTotal: 0,
    }));

    this.fallbackCache = new BoundedMemoryFallback({
      maxEntries: this.policy.fallbackMaxEntries,
      maxBytes: this.policy.fallbackMaxBytes,
      nowMs: this.nowMs,
    });
    this.fallbackRateLimiter = new BoundedFallbackRateLimiter({
      maxEntries: this.policy.rateLimiterMaxEntries,
      nowMs: this.nowMs,
    });
    this.dbProtector = new DbFallbackProtector({
      maxConcurrency: this.policy.dbFallbackMaxConcurrency,
      maxQueue: this.policy.dbFallbackMaxQueue,
      timeoutMs: this.policy.dbFallbackTimeoutMs,
    });
  }

  private async runOp<T>(
    shardId: number,
    op: (client: ResilientRedisClient) => Promise<T>,
    mode: "normal" | "probe" = "normal"
  ): Promise<{ ok: true; value: T; isProbe: boolean } | { ok: false; reason: string }> {
    const client = this.clients[shardId];
    const m = this.metrics[shardId];
    const breaker = this.breakers[shardId];

    if (!client || client.status !== "ready") {
      breaker.recordFailure(new Error("client_not_ready"), "connection", false);
      return { ok: false, reason: client ? "not_ready" : "missing_client" };
    }

    const permit = breaker.tryAcquire(mode);
    if (!permit.allowed) {
      return { ok: false, reason: permit.reason || "circuit_open" };
    }

    m.requests += 1;
    const started = this.nowMs();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const value = await Promise.race([
        op(client),
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Redis operation timed out after ${this.policy.opTimeoutMs}ms`));
          }, this.policy.opTimeoutMs);
        }),
      ]);
      const elapsed = Math.max(0, this.nowMs() - started);
      m.lastLatencyMs = elapsed;
      if (elapsed >= this.policy.latencyThresholdMs) {
        m.latencyWarnings += 1;
        logger.warn("redis_high_latency", { shardId, elapsedMs: elapsed });
      }
      const { recovered } = breaker.recordSuccess(permit.isProbe);
      if (recovered) {
        logger.info("redis_shard_recovered", {
          shardId,
          recoveryDurationMs: breaker.getSnapshot().lastRecoveryDurationMs,
          rampPct: breaker.getRampPct(),
        });
      }
      return { ok: true, value, isProbe: permit.isProbe };
    } catch (err) {
      const elapsed = Math.max(0, this.nowMs() - started);
      m.lastLatencyMs = elapsed;
      const kind = classifyRedisError(err);
      m.errors += 1;
      if (kind === "rate_limit") m.rateLimitErrors += 1;
      if (kind === "timeout") m.timeouts += 1;
      if (kind === "memory_exhausted") m.memoryPressureEvents += 1;
      const { opened } = breaker.recordFailure(err, kind, permit.isProbe);
      if (opened) {
        logger.warn("redis_circuit_opened", { shardId, kind });
      }
      return { ok: false, reason: kind };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private enqueueRebuild(task: RebuildTask): void {
    const dedupe = `${task.shardId}:${task.key}`;
    if (this.rebuildKeys.has(dedupe)) return;
    if (this.rebuildQueue.length >= this.policy.rebuildMaxQueue) {
      this.rebuildStats.dropped += 1;
      return;
    }
    this.rebuildQueue.push(task);
    this.rebuildKeys.add(dedupe);
  }

  public async readCache<T>(params: {
    key: string;
    entityKey: EntityKey;
    category: CacheCategory;
    ttlSec?: number;
    dbSource?: DbFallbackSource;
    loadFromDb?: () => Promise<T | null>;
  }): Promise<{
    value: T | null;
    path: FallbackPath;
    shardId: number;
    hit: boolean;
    degraded: boolean;
  }> {
    const policy = CACHE_CATEGORY_POLICIES[params.category];
    const ttlSec = clampTtlSeconds(params.category, params.ttlSec);
    const primaryShard = this.router.getShardId(params.entityKey);

    // Level 1: Correctly routed Redis shard
    const l1 = await this.runOp(primaryShard, (c) => c.get(params.key));
    if (l1.ok) {
      if (l1.value !== null) {
        try {
          const parsed = JSON.parse(l1.value) as T;
          this.metrics[primaryShard].hits += 1;
          this.pathCounts.level1_primary_redis += 1;
          return {
            value: parsed,
            path: "level1_primary_redis",
            shardId: primaryShard,
            hit: true,
            degraded: false,
          };
        } catch {
          // Malformed payload treated as miss
        }
      }
      this.metrics[primaryShard].misses += 1;
      if (params.loadFromDb) {
        const source: DbFallbackSource = params.dbSource ?? "postgres";
        const dbVal = await this.dbProtector.execute(source, params.key, params.loadFromDb);
        if (dbVal !== null) {
          await this.writeCacheInternal(primaryShard, params.key, params.category, dbVal, ttlSec, false);
        }
        const path: FallbackPath = source === "mongo" ? "level3_mongo" : "level3_postgres";
        this.pathCounts[path] += 1;
        return { value: dbVal, path, shardId: primaryShard, hit: false, degraded: false };
      }
      this.pathCounts.level1_primary_redis += 1;
      return {
        value: null,
        path: "level1_primary_redis",
        shardId: primaryShard,
        hit: false,
        degraded: false,
      };
    }

    // Level 2: Healthy alternate Redis shard ONLY for safe reconstructable categories
    if (policy.allowLevel2HealthyFallback && this.clients.length > 1) {
      const probes = Math.min(this.policy.maxLevel2Probes, this.clients.length - 1);
      for (let offset = 1; offset <= probes; offset++) {
        const altShard = (primaryShard + offset) % this.clients.length;
        if (this.breakers[altShard].getState() !== "CLOSED") continue;
        const l2 = await this.runOp(altShard, (c) => c.get(params.key));
        if (l2.ok && l2.value !== null) {
          try {
            const parsed = JSON.parse(l2.value) as T;
            this.metrics[altShard].hits += 1;
            this.pathCounts.level2_healthy_redis += 1;
            logger.info("redis_fallback_used", {
              category: params.category,
              primaryShard,
              servedByShard: altShard,
              path: "level2_healthy_redis",
              reason: l1.reason,
            });
            return {
              value: parsed,
              path: "level2_healthy_redis",
              shardId: altShard,
              hit: true,
              degraded: true,
            };
          } catch {
            // Continue fallback
          }
        }
      }
    }

    // Level 4 short-lived memory cache shields PG/Mongo during active Redis outage
    const memRaw = this.fallbackCache.get(params.key);
    if (memRaw !== null) {
      try {
        const parsed = JSON.parse(memRaw) as T;
        this.pathCounts.level4_memory += 1;
        return {
          value: parsed,
          path: "level4_memory",
          shardId: primaryShard,
          hit: true,
          degraded: true,
        };
      } catch {
        this.fallbackCache.invalidate(params.key);
      }
    }

    // Level 3: Authoritative PostgreSQL / MongoDB read
    if (params.loadFromDb) {
      const source: DbFallbackSource = params.dbSource ?? "postgres";
      const dbVal = await this.dbProtector.execute(source, params.key, params.loadFromDb);
      if (dbVal !== null) {
        const serialized = JSON.stringify(dbVal);
        if (Buffer.byteLength(serialized, "utf8") <= policy.maxValueBytes) {
          if (policy.staleFallbackTtlSec > 0) {
            this.fallbackCache.set(
              params.key,
              serialized,
              policy.staleFallbackTtlSec,
              params.category
            );
          }
          this.enqueueRebuild({
            shardId: primaryShard,
            key: params.key,
            category: params.category,
            serialized,
            ttlSec,
          });
        }
      }
      const path: FallbackPath = source === "mongo" ? "level3_mongo" : "level3_postgres";
      this.pathCounts[path] += 1;
      logger.warn("redis_fallback_used", {
        category: params.category,
        primaryShard,
        path,
        reason: l1.reason,
      });
      return { value: dbVal, path, shardId: primaryShard, hit: false, degraded: true };
    }

    this.pathCounts.level4_memory += 1;
    return {
      value: null,
      path: "level4_memory",
      shardId: primaryShard,
      hit: false,
      degraded: true,
    };
  }

  private async writeCacheInternal(
    shardId: number,
    key: string,
    category: CacheCategory,
    value: unknown,
    ttlSec: number,
    storeFallbackOnFail: boolean
  ): Promise<{ stored: boolean; path: FallbackPath }> {
    const policy = CACHE_CATEGORY_POLICIES[category];
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, "utf8") > policy.maxValueBytes) {
      this.metrics[shardId].writesSkipped += 1;
      this.pathCounts.write_skipped += 1;
      return { stored: false, path: "write_skipped" };
    }

    const res = await this.runOp(shardId, (c) => c.set(key, serialized, "EX", ttlSec));
    if (res.ok) {
      this.metrics[shardId].writes += 1;
      this.pathCounts.level1_primary_redis += 1;
      return { stored: true, path: "level1_primary_redis" };
    }

    this.metrics[shardId].writesSkipped += 1;
    if (storeFallbackOnFail && policy.staleFallbackTtlSec > 0) {
      this.fallbackCache.set(key, serialized, policy.staleFallbackTtlSec, category);
    }
    this.pathCounts.write_skipped += 1;
    return { stored: false, path: "write_skipped" };
  }

  public async writeCache(params: {
    key: string;
    entityKey: EntityKey;
    category: CacheCategory;
    value: unknown;
    ttlSec?: number;
  }): Promise<{ stored: boolean; path: FallbackPath; shardId: number }> {
    const shardId = this.router.getShardId(params.entityKey);
    const ttlSec = clampTtlSeconds(params.category, params.ttlSec);
    const res = await this.writeCacheInternal(
      shardId,
      params.key,
      params.category,
      params.value,
      ttlSec,
      true
    );
    return { ...res, shardId };
  }

  public async invalidateCache(params: {
    key: string;
    entityKey: EntityKey;
  }): Promise<{ invalidatedRedis: boolean; shardId: number }> {
    const shardId = this.router.getShardId(params.entityKey);
    this.fallbackCache.invalidate(params.key);
    const res = await this.runOp(shardId, (c) => c.del(params.key));
    return { invalidatedRedis: res.ok, shardId };
  }

  public async writeSession<T>(params: {
    key: string;
    entityKey: EntityKey;
    value: T;
    ttlSec?: number;
    saveToPersistent?: (value: T, ttlSec: number) => Promise<void>;
  }): Promise<{ path: FallbackPath; shardId: number; degraded: boolean }> {
    const ttlSec = clampTtlSeconds("session_temp", params.ttlSec);
    const shardId = this.router.getShardId(params.entityKey);
    const serialized = JSON.stringify(params.value);

    const res = await this.runOp(shardId, (c) => c.set(params.key, serialized, "EX", ttlSec));
    if (res.ok) {
      this.metrics[shardId].writes += 1;
      this.pathCounts.level1_primary_redis += 1;
      return { path: "level1_primary_redis", shardId, degraded: false };
    }

    if (params.saveToPersistent) {
      await params.saveToPersistent(params.value, ttlSec);
      this.pathCounts.session_persistent_fallback += 1;
      return { path: "session_persistent_fallback", shardId, degraded: true };
    }

    this.fallbackCache.set(params.key, serialized, ttlSec, "session_temp");
    this.pathCounts.level4_memory += 1;
    return { path: "level4_memory", shardId, degraded: true };
  }

  public async readSession<T>(params: {
    key: string;
    entityKey: EntityKey;
    loadFromPersistent?: () => Promise<T | null>;
  }): Promise<{ value: T | null; path: FallbackPath; shardId: number; degraded: boolean }> {
    const shardId = this.router.getShardId(params.entityKey);
    const res = await this.runOp(shardId, (c) => c.get(params.key));
    if (res.ok && res.value !== null) {
      this.metrics[shardId].hits += 1;
      this.pathCounts.level1_primary_redis += 1;
      return {
        value: JSON.parse(res.value) as T,
        path: "level1_primary_redis",
        shardId,
        degraded: false,
      };
    }

    const mem = this.fallbackCache.get(params.key);
    if (mem !== null) {
      this.pathCounts.level4_memory += 1;
      return {
        value: JSON.parse(mem) as T,
        path: "level4_memory",
        shardId,
        degraded: !res.ok,
      };
    }

    if (params.loadFromPersistent) {
      const persisted = await params.loadFromPersistent();
      this.pathCounts.session_persistent_fallback += 1;
      return {
        value: persisted,
        path: "session_persistent_fallback",
        shardId,
        degraded: !res.ok,
      };
    }

    this.pathCounts.level4_memory += 1;
    return { value: null, path: "level4_memory", shardId, degraded: !res.ok };
  }

  // Never redirects an existing rate-limit counter to another shard and never disables limits.
  public async checkRateLimit(params: {
    key: string;
    entityKey: EntityKey;
    maxRequests: number;
    windowSeconds: number;
  }): Promise<{
    allowed: boolean;
    remaining: number;
    path: FallbackPath;
    consistency: "redis_shard_atomic" | "local_instance_bounded";
    shardId: number;
  }> {
    const shardId = this.router.getShardId(params.entityKey);
    const safeWindow = clampTtlSeconds("rate_limit", params.windowSeconds);

    const res = await this.runOp(shardId, async (c) => {
      if (typeof c.eval === "function") {
        const val = await c.eval(RATE_LIMIT_LUA, 1, params.key, String(safeWindow));
        return Number(val);
      }
      const count = await c.incr(params.key);
      if (count === 1) {
        await c.expire(params.key, safeWindow);
      }
      return count;
    });

    if (res.ok) {
      this.pathCounts.level1_primary_redis += 1;
      return {
        allowed: res.value <= params.maxRequests,
        remaining: Math.max(0, params.maxRequests - res.value),
        path: "level1_primary_redis",
        consistency: "redis_shard_atomic",
        shardId,
      };
    }

    const fb = this.fallbackRateLimiter.consume(params.key, params.maxRequests, safeWindow);
    this.pathCounts.level4_rate_limiter += 1;
    return {
      allowed: fb.allowed,
      remaining: fb.remaining,
      path: "level4_rate_limiter",
      consistency: fb.consistency,
      shardId,
    };
  }

  // Strict fail-closed lock: never pretends a distributed lock was acquired during Redis outage.
  public async acquireDistributedLock(params: {
    key: string;
    entityKey: EntityKey;
    ownerId: string;
    ttlSeconds: number;
  }): Promise<{
    acquired: boolean;
    degraded: boolean;
    path: FallbackPath;
    shardId: number;
    reason?: string;
  }> {
    const shardId = this.router.getShardId(params.entityKey);
    const safeTtl = clampTtlSeconds("lock", params.ttlSeconds);
    const res = await this.runOp(shardId, (c) =>
      c.set(params.key, params.ownerId, "EX", safeTtl, "NX")
    );

    if (!res.ok) {
      this.pathCounts.fail_closed_lock += 1;
      logger.warn("redis_lock_fail_closed", { shardId, reason: res.reason });
      return {
        acquired: false,
        degraded: true,
        path: "fail_closed_lock",
        shardId,
        reason: res.reason,
      };
    }

    this.pathCounts.level1_primary_redis += 1;
    const ok = res.value === "OK";
    return {
      acquired: ok,
      degraded: false,
      path: "level1_primary_redis",
      shardId,
      reason: ok ? undefined : "already_held",
    };
  }

  public async renewDistributedLock(params: {
    key: string;
    entityKey: EntityKey;
    ownerId: string;
    ttlSeconds: number;
  }): Promise<boolean> {
    const shardId = this.router.getShardId(params.entityKey);
    const safeTtl = clampTtlSeconds("lock", params.ttlSeconds);
    const res = await this.runOp(shardId, async (c) => {
      if (typeof c.eval !== "function") return false;
      const out = await c.eval(
        RENEW_LEASE_LUA,
        1,
        params.key,
        params.ownerId,
        String(safeTtl)
      );
      return Number(out) === 1;
    });
    return res.ok && res.value;
  }

  public async releaseDistributedLock(params: {
    key: string;
    entityKey: EntityKey;
    ownerId: string;
  }): Promise<boolean> {
    const shardId = this.router.getShardId(params.entityKey);
    const res = await this.runOp(shardId, async (c) => {
      if (typeof c.eval !== "function") return false;
      const out = await c.eval(RELEASE_LEASE_LUA, 1, params.key, params.ownerId);
      return Number(out) === 1;
    });
    return res.ok && res.value;
  }

  public async probeHealth(options: { checkMemoryInfo?: boolean } = {}): Promise<{
    probedShards: number[];
    recoveredShards: number[];
    expiredFallbackCleaned: number;
    rebuilt: number;
  }> {
    const probedShards: number[] = [];
    const recoveredShards: number[] = [];

    for (let i = 0; i < this.clients.length; i++) {
      const state = this.breakers[i].getState();
      if (state === "OPEN") continue; // Respect cooldown — no retry storm
      if (state === "HALF_OPEN" || options.checkMemoryInfo) {
        probedShards.push(i);
        const pingRes = await this.runOp(
          i,
          (c) => c.ping(),
          state === "HALF_OPEN" ? "probe" : "normal"
        );
        if (pingRes.ok && state === "HALF_OPEN" && this.breakers[i].getState() === "CLOSED") {
          recoveredShards.push(i);
        }
        if (pingRes.ok && options.checkMemoryInfo && this.clients[i]?.info) {
          const infoRes = await this.runOp(i, (c) => c.info!("memory"));
          if (infoRes.ok) {
            const parsed = parseRedisMemoryInfo(infoRes.value);
            const ratio =
              parsed.maxMemoryBytes > 0 ? parsed.usedMemoryBytes / parsed.maxMemoryBytes : 0;
            if (ratio >= this.policy.memoryPressureRatio) {
              this.metrics[i].memoryPressureEvents += 1;
              this.breakers[i].recordFailure(
                new Error(`memory_ratio=${ratio.toFixed(2)}`),
                "memory_exhausted",
                false
              );
            }
            const delta = parsed.evictedKeys - this.metrics[i].lastEvictedKeysTotal;
            if (this.metrics[i].lastEvictedKeysTotal > 0 && delta > 0) {
              this.metrics[i].evictionsObserved += delta;
              if (delta >= this.policy.evictionDeltaThreshold) {
                this.metrics[i].memoryPressureEvents += 1;
                logger.warn("redis_eviction_pressure", { shardId: i, evictedDelta: delta });
              }
            }
            this.metrics[i].lastEvictedKeysTotal = parsed.evictedKeys;
          }
        }
      }
    }

    const expiredFallbackCleaned =
      this.fallbackCache.cleanupExpired(250) + this.fallbackRateLimiter.cleanupExpired(250);
    const rebuilt = await this.drainRebuildQueue(this.policy.rebuildBatchSize);
    return { probedShards, recoveredShards, expiredFallbackCleaned, rebuilt };
  }

  public async drainRebuildQueue(maxItems: number = this.policy.rebuildBatchSize): Promise<number> {
    let rebuilt = 0;
    const remaining: RebuildTask[] = [];
    for (const task of this.rebuildQueue) {
      if (rebuilt >= maxItems) {
        remaining.push(task);
        continue;
      }
      if (this.breakers[task.shardId].getState() !== "CLOSED") {
        remaining.push(task);
        continue;
      }
      const res = await this.runOp(task.shardId, (c) =>
        c.set(task.key, task.serialized, "EX", task.ttlSec)
      );
      this.rebuildKeys.delete(`${task.shardId}:${task.key}`);
      if (res.ok) {
        this.metrics[task.shardId].writes += 1;
        rebuilt += 1;
        this.rebuildStats.completed += 1;
      } else {
        this.rebuildStats.failed += 1;
      }
    }
    this.rebuildQueue.length = 0;
    this.rebuildQueue.push(...remaining);
    return rebuilt;
  }

  public startMaintenanceLoop(intervalMs: number = this.policy.cleanupIntervalMs): void {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(() => {
      void this.probeHealth({ checkMemoryInfo: false });
    }, Math.max(100, intervalMs));
    this.maintenanceTimer.unref?.();
  }

  public stopMaintenanceLoop(): void {
    if (!this.maintenanceTimer) return;
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
  }

  public getMetricsSnapshot() {
    return {
      quotaScope: this.policy.providerQuotaScope,
      quotaScopeAdvisory: this.quotaScopeAdvisory,
      shards: this.metrics.map((m, idx) => ({
        ...m,
        circuit: this.breakers[idx].getSnapshot(),
      })),
      fallbackPaths: { ...this.pathCounts },
      fallbackMemory: this.fallbackCache.getStats(),
      fallbackRateLimiter: this.fallbackRateLimiter.getStats(),
      dbFallback: this.dbProtector.getStats(),
      rebuild: {
        pending: this.rebuildQueue.length,
        ...this.rebuildStats,
      },
    };
  }

  public formatPrometheusMetrics(): string {
    const snap = this.getMetricsSnapshot();
    const lines: string[] = [
      "# TYPE aloo_redis_shard_requests_total counter",
      "# TYPE aloo_redis_shard_rate_limit_errors_total counter",
      "# TYPE aloo_redis_shard_timeouts_total counter",
      "# TYPE aloo_redis_shard_hits_total counter",
      "# TYPE aloo_redis_shard_misses_total counter",
      "# TYPE aloo_redis_shard_circuit_state gauge",
      "# TYPE aloo_redis_fallback_path_total counter",
      "# TYPE aloo_redis_fallback_memory_bytes gauge",
      "# TYPE aloo_redis_rebuild_pending gauge",
    ];
    for (const s of snap.shards) {
      const stateVal = s.circuit.state === "CLOSED" ? 0 : s.circuit.state === "HALF_OPEN" ? 1 : 2;
      lines.push(`aloo_redis_shard_requests_total{shard="${s.shardId}"} ${s.requests}`);
      lines.push(`aloo_redis_shard_rate_limit_errors_total{shard="${s.shardId}"} ${s.rateLimitErrors}`);
      lines.push(`aloo_redis_shard_timeouts_total{shard="${s.shardId}"} ${s.timeouts}`);
      lines.push(`aloo_redis_shard_hits_total{shard="${s.shardId}"} ${s.hits}`);
      lines.push(`aloo_redis_shard_misses_total{shard="${s.shardId}"} ${s.misses}`);
      lines.push(`aloo_redis_shard_circuit_state{shard="${s.shardId}"} ${stateVal}`);
    }
    for (const [path, count] of Object.entries(snap.fallbackPaths)) {
      lines.push(`aloo_redis_fallback_path_total{path="${path}"} ${count}`);
    }
    lines.push(`aloo_redis_fallback_memory_bytes ${snap.fallbackMemory.bytes}`);
    lines.push(`aloo_redis_rebuild_pending ${snap.rebuild.pending}`);
    return lines.join("\n") + "\n";
  }
}
