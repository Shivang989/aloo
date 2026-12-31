export type CacheCategory =
  | "user_profile"
  | "economy_balance"
  | "inventory"
  | "group_settings"
  | "leaderboard"
  | "market_metadata"
  | "session_temp"
  | "rate_limit"
  | "lock";

export type ProviderQuotaScope =
  | "per_instance"
  | "per_database"
  | "per_project"
  | "per_account"
  | "unknown";

export interface CategoryCachePolicy {
  defaultTtlSec: number;
  maxTtlSec: number;
  staleFallbackTtlSec: number;
  allowLevel2HealthyFallback: boolean;
  maxValueBytes: number;
}

export const CACHE_CATEGORY_POLICIES: Record<CacheCategory, CategoryCachePolicy> = {
  user_profile: {
    defaultTtlSec: 120,
    maxTtlSec: 300,
    staleFallbackTtlSec: 30,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 16 * 1024,
  },
  economy_balance: {
    defaultTtlSec: 30,
    maxTtlSec: 60,
    staleFallbackTtlSec: 10,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 8 * 1024,
  },
  inventory: {
    defaultTtlSec: 60,
    maxTtlSec: 180,
    staleFallbackTtlSec: 15,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 32 * 1024,
  },
  group_settings: {
    defaultTtlSec: 180,
    maxTtlSec: 600,
    staleFallbackTtlSec: 30,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 16 * 1024,
  },
  leaderboard: {
    defaultTtlSec: 60,
    maxTtlSec: 300,
    staleFallbackTtlSec: 30,
    allowLevel2HealthyFallback: true,
    maxValueBytes: 64 * 1024,
  },
  market_metadata: {
    defaultTtlSec: 300,
    maxTtlSec: 900,
    staleFallbackTtlSec: 60,
    allowLevel2HealthyFallback: true,
    maxValueBytes: 32 * 1024,
  },
  session_temp: {
    defaultTtlSec: 300,
    maxTtlSec: 1800,
    staleFallbackTtlSec: 60,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 16 * 1024,
  },
  rate_limit: {
    defaultTtlSec: 10,
    maxTtlSec: 3600,
    staleFallbackTtlSec: 10,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 256,
  },
  lock: {
    defaultTtlSec: 30,
    maxTtlSec: 120,
    staleFallbackTtlSec: 0,
    allowLevel2HealthyFallback: false,
    maxValueBytes: 256,
  },
};

export interface RedisWorkloadPolicy {
  providerQuotaScope: ProviderQuotaScope;
  opTimeoutMs: number;
  latencyThresholdMs: number;
  failureThreshold: number;
  resetTimeoutMs: number;
  rateLimitCooldownMs: number;
  halfOpenSuccessThreshold: number;
  maxHalfOpenProbes: number;
  rampStepsPct: number[];
  rampStepSuccesses: number;
  maxLevel2Probes: number;
  fallbackMaxEntries: number;
  fallbackMaxBytes: number;
  rateLimiterMaxEntries: number;
  dbFallbackMaxConcurrency: number;
  dbFallbackMaxQueue: number;
  dbFallbackTimeoutMs: number;
  rebuildMaxQueue: number;
  rebuildBatchSize: number;
  cleanupIntervalMs: number;
  memoryPressureRatio: number;
  evictionDeltaThreshold: number;
}

export const DEFAULT_REDIS_WORKLOAD_POLICY: RedisWorkloadPolicy = {
  providerQuotaScope: "unknown",
  opTimeoutMs: 750,
  latencyThresholdMs: 250,
  failureThreshold: 3,
  resetTimeoutMs: 15_000,
  rateLimitCooldownMs: 60_000,
  halfOpenSuccessThreshold: 2,
  maxHalfOpenProbes: 1,
  rampStepsPct: [25, 50, 100],
  rampStepSuccesses: 2,
  maxLevel2Probes: 2,
  fallbackMaxEntries: 2_000,
  fallbackMaxBytes: 8 * 1024 * 1024,
  rateLimiterMaxEntries: 10_000,
  dbFallbackMaxConcurrency: 8,
  dbFallbackMaxQueue: 32,
  dbFallbackTimeoutMs: 2_500,
  rebuildMaxQueue: 500,
  rebuildBatchSize: 10,
  cleanupIntervalMs: 30_000,
  memoryPressureRatio: 0.95,
  evictionDeltaThreshold: 50,
};

const VALID_SCOPES = new Set<ProviderQuotaScope>([
  "per_instance",
  "per_database",
  "per_project",
  "per_account",
  "unknown",
]);

function envPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export function loadRedisWorkloadPolicy(
  env: NodeJS.ProcessEnv = process.env
): RedisWorkloadPolicy {
  const rawScope = (env.REDIS_PROVIDER_QUOTA_SCOPE || "unknown").trim() as ProviderQuotaScope;
  const providerQuotaScope = VALID_SCOPES.has(rawScope) ? rawScope : "unknown";
  return {
    ...DEFAULT_REDIS_WORKLOAD_POLICY,
    providerQuotaScope,
    opTimeoutMs: envPositiveInt(env.REDIS_OP_TIMEOUT_MS, DEFAULT_REDIS_WORKLOAD_POLICY.opTimeoutMs),
    latencyThresholdMs: envPositiveInt(
      env.REDIS_LATENCY_THRESHOLD_MS,
      DEFAULT_REDIS_WORKLOAD_POLICY.latencyThresholdMs
    ),
    failureThreshold: envPositiveInt(
      env.REDIS_FAILURE_THRESHOLD,
      DEFAULT_REDIS_WORKLOAD_POLICY.failureThreshold
    ),
    resetTimeoutMs: envPositiveInt(
      env.REDIS_RESET_TIMEOUT_MS,
      DEFAULT_REDIS_WORKLOAD_POLICY.resetTimeoutMs
    ),
    rateLimitCooldownMs: envPositiveInt(
      env.REDIS_RATE_LIMIT_COOLDOWN_MS,
      DEFAULT_REDIS_WORKLOAD_POLICY.rateLimitCooldownMs
    ),
    fallbackMaxEntries: envPositiveInt(
      env.REDIS_FALLBACK_MAX_ENTRIES,
      DEFAULT_REDIS_WORKLOAD_POLICY.fallbackMaxEntries
    ),
    fallbackMaxBytes: envPositiveInt(
      env.REDIS_FALLBACK_MAX_BYTES,
      DEFAULT_REDIS_WORKLOAD_POLICY.fallbackMaxBytes
    ),
    rateLimiterMaxEntries: envPositiveInt(
      env.REDIS_RL_MAX_ENTRIES,
      DEFAULT_REDIS_WORKLOAD_POLICY.rateLimiterMaxEntries
    ),
    dbFallbackMaxConcurrency: envPositiveInt(
      env.REDIS_DB_FALLBACK_MAX_CONCURRENCY,
      DEFAULT_REDIS_WORKLOAD_POLICY.dbFallbackMaxConcurrency
    ),
    dbFallbackMaxQueue: envPositiveInt(
      env.REDIS_DB_FALLBACK_MAX_QUEUE,
      DEFAULT_REDIS_WORKLOAD_POLICY.dbFallbackMaxQueue
    ),
    dbFallbackTimeoutMs: envPositiveInt(
      env.REDIS_DB_FALLBACK_TIMEOUT_MS,
      DEFAULT_REDIS_WORKLOAD_POLICY.dbFallbackTimeoutMs
    ),
    rebuildMaxQueue: envPositiveInt(
      env.REDIS_REBUILD_MAX_QUEUE,
      DEFAULT_REDIS_WORKLOAD_POLICY.rebuildMaxQueue
    ),
    cleanupIntervalMs: envPositiveInt(
      env.REDIS_CLEANUP_INTERVAL_MS,
      DEFAULT_REDIS_WORKLOAD_POLICY.cleanupIntervalMs
    ),
  };
}

export function clampTtlSeconds(category: CacheCategory, requestedTtlSec?: number): number {
  const policy = CACHE_CATEGORY_POLICIES[category];
  const raw = requestedTtlSec ?? policy.defaultTtlSec;
  if (!Number.isFinite(raw) || raw < 1) return policy.defaultTtlSec;
  return Math.max(1, Math.min(Math.floor(raw), policy.maxTtlSec));
}

export function checkQuotaScopeAdvisory(
  scope: ProviderQuotaScope,
  shardCount: number
): string | null {
  if (shardCount <= 1 || scope === "per_instance") return null;
  if (scope === "unknown") {
    return `REDIS_PROVIDER_QUOTA_SCOPE is unknown with ${shardCount} instances; verify whether limits apply per instance, database, project, or account before assuming multiplied capacity.`;
  }
  return `Provider quota scope is "${scope}" across ${shardCount} Redis instances; deploying ${shardCount} instances does not automatically multiply request quota.`;
}
