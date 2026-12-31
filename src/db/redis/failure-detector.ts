export type RedisFailureKind =
  | "rate_limit"
  | "memory_exhausted"
  | "eviction_pressure"
  | "connection"
  | "timeout"
  | "latency"
  | "pool_exhausted"
  | "unavailable"
  | "other";

export type RedisCircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface RedisCircuitSnapshot {
  name: string;
  state: RedisCircuitState;
  consecutiveFailures: number;
  activeHalfOpenProbes: number;
  halfOpenSuccesses: number;
  lastFailureAt: number | null;
  lastFailureKind: RedisFailureKind | null;
  lastError: string | null;
  rampPct: number;
  lastRecoveredAt: number | null;
  lastRecoveryDurationMs: number | null;
}

export interface RedisMemoryInfo {
  usedMemoryBytes: number;
  maxMemoryBytes: number;
  evictedKeys: number;
}

export function classifyRedisError(err: unknown): RedisFailureKind {
  const message =
    err instanceof Error ? `${err.name} ${err.message}` : String(err ?? "");
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const text = `${code} ${message}`.toLowerCase();

  if (
    text.includes("max requests limit exceeded") ||
    text.includes("rate limit") ||
    text.includes("too many requests") ||
    text.includes("quota") ||
    text.includes("429")
  ) {
    return "rate_limit";
  }
  if (
    text.includes("oom command not allowed") ||
    text.includes("out of memory") ||
    text.includes("usedmemory") ||
    text.includes("maxmemory")
  ) {
    return "memory_exhausted";
  }
  if (
    text.includes("pool exhausted") ||
    text.includes("max number of clients") ||
    text.includes("maxclients") ||
    text.includes("too many clients")
  ) {
    return "pool_exhausted";
  }
  if (
    text.includes("timed out") ||
    text.includes("timeout") ||
    text.includes("etimedout")
  ) {
    return "timeout";
  }
  if (
    text.includes("connection is closed") ||
    text.includes("econnrefused") ||
    text.includes("econnreset") ||
    text.includes("ehostunreach") ||
    text.includes("enotfound") ||
    text.includes("socket closed") ||
    text.includes("stream isn't writeable")
  ) {
    return "connection";
  }
  if (
    text.includes("loading") ||
    text.includes("readonly") ||
    text.includes("clusterdown") ||
    text.includes("busy") ||
    text.includes("tryagain") ||
    text.includes("unavailable") ||
    text.includes("503")
  ) {
    return "unavailable";
  }
  return "other";
}

export function parseRedisMemoryInfo(rawInfo: string): RedisMemoryInfo {
  const getMetric = (key: string): number => {
    const match = rawInfo.match(new RegExp(`^${key}:(\\d+)\\s*$`, "m"));
    return match ? Number.parseInt(match[1], 10) : 0;
  };
  return {
    usedMemoryBytes: getMetric("used_memory"),
    maxMemoryBytes: getMetric("maxmemory"),
    evictedKeys: getMetric("evicted_keys"),
  };
}

export interface RedisShardBreakerOptions {
  name: string;
  failureThreshold: number;
  resetTimeoutMs: number;
  rateLimitCooldownMs: number;
  halfOpenSuccessThreshold: number;
  maxHalfOpenProbes: number;
  rampStepsPct: number[];
  rampStepSuccesses: number;
  nowMs?: () => number;
}

const IMMEDIATE_OPEN_KINDS = new Set<RedisFailureKind>([
  "rate_limit",
  "memory_exhausted",
  "pool_exhausted",
]);

export class RedisShardCircuitBreaker {
  private readonly opts: RedisShardBreakerOptions;
  private readonly nowMs: () => number;
  private state: RedisCircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private activeHalfOpenProbes = 0;
  private halfOpenSuccesses = 0;
  private openedAt: number | null = null;
  private cooldownMs: number;
  private lastFailureAt: number | null = null;
  private lastFailureKind: RedisFailureKind | null = null;
  private lastError: string | null = null;
  private rampStepIndex: number;
  private rampSuccesses = 0;
  private rampCounter = 0;
  private lastRecoveredAt: number | null = null;
  private lastRecoveryDurationMs: number | null = null;

  constructor(opts: RedisShardBreakerOptions) {
    this.opts = {
      ...opts,
      rampStepsPct: opts.rampStepsPct.length > 0 ? opts.rampStepsPct : [100],
    };
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.cooldownMs = opts.resetTimeoutMs;
    this.rampStepIndex = this.opts.rampStepsPct.length - 1;
  }

  public getState(): RedisCircuitState {
    if (
      this.state === "OPEN" &&
      this.openedAt !== null &&
      this.nowMs() - this.openedAt >= this.cooldownMs
    ) {
      return "HALF_OPEN";
    }
    return this.state;
  }

  public getRampPct(): number {
    return this.opts.rampStepsPct[this.rampStepIndex] ?? 100;
  }

  public tryAcquire(
    mode: "normal" | "probe" = "normal"
  ): { allowed: boolean; isProbe: boolean; reason?: string } {
    const now = this.nowMs();

    if (this.state === "OPEN") {
      if (this.openedAt !== null && now - this.openedAt >= this.cooldownMs) {
        this.state = "HALF_OPEN";
        this.activeHalfOpenProbes = 0;
        this.halfOpenSuccesses = 0;
      } else {
        return { allowed: false, isProbe: false, reason: "circuit_open" };
      }
    }

    if (this.state === "HALF_OPEN") {
      if (this.activeHalfOpenProbes >= this.opts.maxHalfOpenProbes) {
        return { allowed: false, isProbe: false, reason: "half_open_probe_busy" };
      }
      this.activeHalfOpenProbes += 1;
      return { allowed: true, isProbe: true };
    }

    // CLOSED state: enforce deterministic gradual ramp-up after outage recovery
    const rampPct = this.getRampPct();
    if (mode === "normal" && rampPct < 100) {
      const slot = this.rampCounter % 100;
      this.rampCounter = (this.rampCounter + 1) % 10000;
      // Distribute slots evenly across 0..99 (e.g., 25% -> every 4th slot, 50% -> every 2nd slot)
      const stride = Math.max(1, Math.round(100 / rampPct));
      if (slot % stride !== 0) {
        return { allowed: false, isProbe: false, reason: "recovery_ramp_holdback" };
      }
    }

    return { allowed: true, isProbe: false };
  }

  public recordSuccess(isProbe: boolean = false): { recovered: boolean } {
    const now = this.nowMs();

    if (this.state === "HALF_OPEN" || isProbe) {
      this.activeHalfOpenProbes = Math.max(0, this.activeHalfOpenProbes - 1);
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.opts.halfOpenSuccessThreshold) {
        this.state = "CLOSED";
        this.consecutiveFailures = 0;
        this.halfOpenSuccesses = 0;
        this.lastRecoveredAt = now;
        this.lastRecoveryDurationMs =
          this.openedAt !== null ? Math.max(0, now - this.openedAt) : 0;
        this.openedAt = null;
        this.cooldownMs = this.opts.resetTimeoutMs;
        this.rampStepIndex = 0;
        this.rampSuccesses = 0;
        this.rampCounter = 0;
        return { recovered: true };
      }
      return { recovered: false };
    }

    this.consecutiveFailures = 0;
    if (this.rampStepIndex < this.opts.rampStepsPct.length - 1) {
      this.rampSuccesses += 1;
      if (this.rampSuccesses >= this.opts.rampStepSuccesses) {
        this.rampStepIndex += 1;
        this.rampSuccesses = 0;
      }
    }
    return { recovered: false };
  }

  public recordFailure(
    err: unknown,
    kind: RedisFailureKind = classifyRedisError(err),
    isProbe: boolean = false
  ): { opened: boolean } {
    const now = this.nowMs();
    const message = (err instanceof Error ? err.message : String(err ?? "")).slice(0, 300);

    this.lastFailureAt = now;
    this.lastFailureKind = kind;
    this.lastError = message;
    this.consecutiveFailures += 1;

    if (this.state === "HALF_OPEN" || isProbe) {
      this.activeHalfOpenProbes = Math.max(0, this.activeHalfOpenProbes - 1);
      this.halfOpenSuccesses = 0;
      this.state = "OPEN";
      this.openedAt = now;
      this.cooldownMs = IMMEDIATE_OPEN_KINDS.has(kind)
        ? this.opts.rateLimitCooldownMs
        : this.opts.resetTimeoutMs;
      return { opened: true };
    }

    const shouldOpen =
      IMMEDIATE_OPEN_KINDS.has(kind) ||
      this.consecutiveFailures >= this.opts.failureThreshold;
    if (shouldOpen) {
      const wasOpen = this.state === "OPEN";
      this.state = "OPEN";
      this.openedAt = now;
      this.cooldownMs =
        kind === "rate_limit" || kind === "memory_exhausted"
          ? this.opts.rateLimitCooldownMs
          : this.opts.resetTimeoutMs;
      return { opened: !wasOpen };
    }
    return { opened: false };
  }

  public getSnapshot(): RedisCircuitSnapshot {
    return {
      name: this.opts.name,
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      activeHalfOpenProbes: this.activeHalfOpenProbes,
      halfOpenSuccesses: this.halfOpenSuccesses,
      lastFailureAt: this.lastFailureAt,
      lastFailureKind: this.lastFailureKind,
      lastError: this.lastError,
      rampPct: this.getRampPct(),
      lastRecoveredAt: this.lastRecoveredAt,
      lastRecoveryDurationMs: this.lastRecoveryDurationMs,
    };
  }
}
