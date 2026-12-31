import { getRedisClient, getRedisStatus } from "./clients/redis";
import { CircuitBreaker, CircuitOpenError } from "../resilience/circuit-breaker";
import { logger } from "../observability/logger";

const fallbackCache = new Map<string, { value: string; expiresAt: number }>();
const fallbackRateLimits = new Map<string, { count: number; expiresAt: number }>();
const fallbackLocks = new Map<string, { owner: string; expiresAt: number }>();
const fallbackSignals = new Set<string>();

export const redisCacheCircuit = new CircuitBreaker({
  name: "redis_cache",
  failureThreshold: 3,
  resetTimeoutMs: 15_000,
  maxHalfOpenProbes: 1,
});

export function getRateLimiterMode(): "redis" | "memory_fallback" {
  if (getRedisStatus() === "connected" && redisCacheCircuit.getSnapshot().state !== "OPEN") {
    return "redis";
  }
  return "memory_fallback";
}

function cleanupExpiredFallback(now: number): void {
  if (fallbackCache.size > 5000) {
    for (const [k, v] of fallbackCache.entries()) {
      if (v.expiresAt <= now) fallbackCache.delete(k);
    }
  }
  if (fallbackRateLimits.size > 5000) {
    for (const [k, v] of fallbackRateLimits.entries()) {
      if (v.expiresAt <= now) fallbackRateLimits.delete(k);
    }
  }
  if (fallbackLocks.size > 5000) {
    for (const [k, v] of fallbackLocks.entries()) {
      if (v.expiresAt <= now) fallbackLocks.delete(k);
    }
  }
}

async function runRedisWithFallback<T>(
  opName: string,
  redisOp: (client: NonNullable<ReturnType<typeof getRedisClient>>) => Promise<T>,
  fallbackOp: () => T
): Promise<T> {
  const redis = getRedisClient();
  if (redis && redisCacheCircuit.tryAcquireProbe()) {
    try {
      const value = await redisOp(redis);
      redisCacheCircuit.recordSuccess();
      return value;
    } catch (err) {
      if (!(err instanceof CircuitOpenError)) {
        redisCacheCircuit.recordFailure(err);
      }
      logger.warn("redis_op_fallback", { op: opName, error: err });
    }
  }
  return fallbackOp();
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  return runRedisWithFallback(
    "cache_get_json",
    async (redis) => {
      const raw = await redis.get(key);
      if (!raw) return null;
      return JSON.parse(raw) as T;
    },
    () => {
      const now = Date.now();
      const entry = fallbackCache.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now) {
        fallbackCache.delete(key);
        return null;
      }
      try {
        return JSON.parse(entry.value) as T;
      } catch {
        return null;
      }
    }
  );
}

export async function cacheSetJson(
  key: string,
  value: unknown,
  ttlSeconds: number
): Promise<void> {
  const serialized = JSON.stringify(value);
  await runRedisWithFallback(
    "cache_set_json",
    async (redis) => {
      await redis.set(key, serialized, "EX", ttlSeconds);
    },
    () => {
      const now = Date.now();
      cleanupExpiredFallback(now);
      fallbackCache.set(key, {
        value: serialized,
        expiresAt: now + ttlSeconds * 1000,
      });
    }
  );
}

export async function cacheDelete(key: string): Promise<void> {
  await runRedisWithFallback(
    "cache_delete",
    async (redis) => {
      await redis.del(key);
    },
    () => undefined
  );
  fallbackCache.delete(key);
}

export async function cacheDeleteByPrefix(prefix: string): Promise<void> {
  await runRedisWithFallback(
    "cache_delete_prefix",
    async (redis) => {
      let cursor = "0";
      do {
        const [nextCursor, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 100);
        cursor = nextCursor;
        if (keys.length > 0) {
          await redis.del(...keys);
        }
      } while (cursor !== "0");
    },
    () => undefined
  );

  for (const key of fallbackCache.keys()) {
    if (key.startsWith(prefix)) {
      fallbackCache.delete(key);
    }
  }
}

export async function checkRateLimit(
  key: string,
  maxRequests: number,
  windowSeconds: number
): Promise<{ allowed: boolean; remaining: number }> {
  return runRedisWithFallback(
    "rate_limit",
    async (redis) => {
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, windowSeconds);
      }
      return {
        allowed: count <= maxRequests,
        remaining: Math.max(0, maxRequests - count),
      };
    },
    () => {
      const now = Date.now();
      cleanupExpiredFallback(now);
      const current = fallbackRateLimits.get(key);
      if (!current || current.expiresAt <= now) {
        fallbackRateLimits.set(key, { count: 1, expiresAt: now + windowSeconds * 1000 });
        return { allowed: true, remaining: Math.max(0, maxRequests - 1) };
      }
      current.count += 1;
      return {
        allowed: current.count <= maxRequests,
        remaining: Math.max(0, maxRequests - current.count),
      };
    }
  );
}

export async function acquireLockLease(
  lockKey: string,
  ownerId: string,
  ttlSeconds: number
): Promise<boolean> {
  return runRedisWithFallback(
    "acquire_lock",
    async (redis) => {
      const res = await redis.set(lockKey, ownerId, "EX", ttlSeconds, "NX");
      return res === "OK";
    },
    () => {
      const now = Date.now();
      cleanupExpiredFallback(now);
      const existing = fallbackLocks.get(lockKey);
      if (existing && existing.expiresAt > now) {
        return existing.owner === ownerId;
      }
      fallbackLocks.set(lockKey, { owner: ownerId, expiresAt: now + ttlSeconds * 1000 });
      return true;
    }
  );
}

const RENEW_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

export async function renewLockLease(
  lockKey: string,
  ownerId: string,
  ttlSeconds: number
): Promise<boolean> {
  const safeTtl = Math.max(1, Math.floor(ttlSeconds));
  return runRedisWithFallback(
    "renew_lock",
    async (redis) => {
      const res = await redis.eval(
        RENEW_LEASE_LUA,
        1,
        lockKey,
        ownerId,
        String(safeTtl)
      );
      return Number(res) === 1;
    },
    () => {
      const now = Date.now();
      cleanupExpiredFallback(now);
      const existing = fallbackLocks.get(lockKey);
      if (!existing || existing.expiresAt <= now || existing.owner !== ownerId) {
        return false;
      }
      existing.expiresAt = now + safeTtl * 1000;
      return true;
    }
  );
}

export async function releaseLockLease(lockKey: string, ownerId: string): Promise<void> {
  await runRedisWithFallback(
    "release_lock",
    async (redis) => {
      const current = await redis.get(lockKey);
      if (current === ownerId) {
        await redis.del(lockKey);
      }
    },
    () => undefined
  );
  const existing = fallbackLocks.get(lockKey);
  if (existing && existing.owner === ownerId) {
    fallbackLocks.delete(lockKey);
  }
}

export async function setControlSignal(signalKey: string, ttlSeconds: number = 86400): Promise<void> {
  await runRedisWithFallback(
    "set_signal",
    async (redis) => {
      await redis.set(signalKey, "1", "EX", ttlSeconds);
    },
    () => {
      fallbackSignals.add(signalKey);
    }
  );
}

export async function hasControlSignal(signalKey: string): Promise<boolean> {
  return runRedisWithFallback(
    "has_signal",
    async (redis) => {
      const val = await redis.get(signalKey);
      return val === "1";
    },
    () => fallbackSignals.has(signalKey)
  );
}

export async function clearControlSignal(signalKey: string): Promise<void> {
  await runRedisWithFallback(
    "clear_signal",
    async (redis) => {
      await redis.del(signalKey);
    },
    () => undefined
  );
  fallbackSignals.delete(signalKey);
}

export async function acquireWorkerLease(
  lockKey: string,
  ownerId: string,
  ttlSeconds: number
): Promise<boolean> {
  return acquireLockLease(lockKey, ownerId, ttlSeconds);
}

export async function renewWorkerLease(
  lockKey: string,
  ownerId: string,
  ttlSeconds: number
): Promise<boolean> {
  return renewLockLease(lockKey, ownerId, ttlSeconds);
}

export async function releaseWorkerLease(
  lockKey: string,
  ownerId: string
): Promise<void> {
  return releaseLockLease(lockKey, ownerId);
}

export async function signalWorkerWake(
  signalKey: string,
  ttlSeconds: number = 86400
): Promise<void> {
  return setControlSignal(signalKey, ttlSeconds);
}

export async function consumeWorkerWake(signalKey: string): Promise<boolean> {
  const active = await hasControlSignal(signalKey);
  if (active) {
    await clearControlSignal(signalKey);
  }
  return active;
}
