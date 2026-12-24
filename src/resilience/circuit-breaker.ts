export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold?: number;
  resetTimeoutMs?: number;
  maxHalfOpenProbes?: number;
  halfOpenSuccessThreshold?: number;
  now?: () => number;
}

export interface CircuitSnapshot {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  activeHalfOpenProbes: number;
  halfOpenSuccesses: number;
  lastFailureAt: number | null;
  lastError: string | null;
}

export class CircuitBreaker {
  private readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly maxHalfOpenProbes: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly now: () => number;

  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private activeHalfOpenProbes = 0;
  private halfOpenSuccesses = 0;
  private openedAt: number | null = null;
  private lastFailureAt: number | null = null;
  private lastError: string | null = null;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.resetTimeoutMs = Math.max(100, options.resetTimeoutMs ?? 30_000);
    this.maxHalfOpenProbes = Math.max(1, options.maxHalfOpenProbes ?? 1);
    this.halfOpenSuccessThreshold = Math.max(1, options.halfOpenSuccessThreshold ?? 1);
    this.now = options.now ?? (() => Date.now());
  }

  public tryAcquireProbe(): boolean {
    if (this.state === "CLOSED") return true;

    if (this.state === "OPEN") {
      if (this.openedAt !== null && this.now() - this.openedAt >= this.resetTimeoutMs) {
        this.state = "HALF_OPEN";
        this.activeHalfOpenProbes = 0;
        this.halfOpenSuccesses = 0;
      } else {
        return false;
      }
    }

    if (this.activeHalfOpenProbes >= this.maxHalfOpenProbes) {
      return false;
    }

    this.activeHalfOpenProbes += 1;
    return true;
  }

  public releaseProbeWithoutOutcome(): void {
    if (this.state === "HALF_OPEN" && this.activeHalfOpenProbes > 0) {
      this.activeHalfOpenProbes -= 1;
    }
  }

  public recordSuccess(): void {
    if (this.state === "HALF_OPEN") {
      if (this.activeHalfOpenProbes > 0) this.activeHalfOpenProbes -= 1;
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.state = "CLOSED";
        this.consecutiveFailures = 0;
        this.halfOpenSuccesses = 0;
        this.openedAt = null;
        this.lastError = null;
      }
      return;
    }
    this.consecutiveFailures = 0;
    this.state = "CLOSED";
  }

  public recordFailure(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.consecutiveFailures += 1;
    this.lastFailureAt = this.now();
    this.lastError = message.slice(0, 200);

    if (this.state === "HALF_OPEN") {
      if (this.activeHalfOpenProbes > 0) this.activeHalfOpenProbes -= 1;
      this.state = "OPEN";
      this.openedAt = this.now();
      this.halfOpenSuccesses = 0;
      return;
    }

    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = this.now();
    }
  }

  public getSnapshot(): CircuitSnapshot {
    return {
      name: this.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      activeHalfOpenProbes: this.activeHalfOpenProbes,
      halfOpenSuccesses: this.halfOpenSuccesses,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
    };
  }
}

export class CircuitOpenError extends Error {
  public readonly circuitName: string;
  constructor(circuitName: string) {
    super(`Circuit breaker is OPEN for ${circuitName}`);
    this.name = "CircuitOpenError";
    this.circuitName = circuitName;
  }
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  attemptTimeoutMs?: number;
  signal?: AbortSignal;
  isSafeToRetry: (err: unknown) => boolean;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Operation aborted"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Operation aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runWithTimeout<T>(fn: () => Promise<T>, timeoutMs?: number): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return fn();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Operation timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function retrySafeOperation<T>(
  operation: () => Promise<T>,
  options: RetryOptions
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(10, options.baseDelayMs ?? 150);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 3_000);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Operation aborted");
    }
    try {
      return await runWithTimeout(operation, options.attemptTimeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || options.signal?.aborted || !options.isSafeToRetry(err)) {
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * Math.max(10, expDelay * 0.25));
      await sleepWithAbort(expDelay + jitter, options.signal);
    }
  }
  throw lastErr;
}

export function isReadOnlyOrIdempotentNetworkError(err: unknown): boolean {
  if (err instanceof CircuitOpenError) return false;
  const e = err as { code?: string };
  const code = String(e?.code ?? "");
  return new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "08000",
    "08003",
    "08006",
    "57P01",
    "57P02",
    "57P03",
  ]).has(code);
}
