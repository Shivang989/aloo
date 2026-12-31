import { CacheCategory } from "./policy";

interface FallbackEntry {
  value: string;
  byteSize: number;
  expiresAt: number;
  lastAccessAt: number;
  category: CacheCategory;
}

export class BoundedMemoryFallback {
  private readonly store = new Map<string, FallbackEntry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly nowMs: () => number;
  private totalBytes = 0;
  private evictions = 0;
  private expirations = 0;

  constructor(params: {
    maxEntries: number;
    maxBytes: number;
    nowMs?: () => number;
  }) {
    this.maxEntries = Math.max(1, params.maxEntries);
    this.maxBytes = Math.max(256, params.maxBytes);
    this.nowMs = params.nowMs ?? (() => Date.now());
  }

  public get(key: string): string | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    const now = this.nowMs();
    if (entry.expiresAt <= now) {
      this.deleteEntry(key, entry, true);
      return null;
    }
    entry.lastAccessAt = now;
    // Refresh Map insertion order for O(1) approximate LRU eviction
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  public set(
    key: string,
    serialized: string,
    ttlSeconds: number,
    category: CacheCategory
  ): boolean {
    if (ttlSeconds <= 0) return false;
    const byteSize = Buffer.byteLength(key, "utf8") + Buffer.byteLength(serialized, "utf8");
    const singleCap = Math.max(256, Math.floor(this.maxBytes / 4));
    if (byteSize > singleCap || byteSize > this.maxBytes) {
      return false;
    }

    const existing = this.store.get(key);
    if (existing) {
      this.deleteEntry(key, existing, false);
    }

    this.cleanupExpired(64);
    while (
      this.store.size > 0 &&
      (this.store.size >= this.maxEntries || this.totalBytes + byteSize > this.maxBytes)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.store.get(oldestKey);
      if (oldest) {
        this.deleteEntry(oldestKey, oldest, false);
        this.evictions += 1;
      }
    }

    const now = this.nowMs();
    this.store.set(key, {
      value: serialized,
      byteSize,
      expiresAt: now + Math.floor(ttlSeconds) * 1000,
      lastAccessAt: now,
      category,
    });
    this.totalBytes += byteSize;
    return true;
  }

  public invalidate(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    this.deleteEntry(key, entry, false);
    return true;
  }

  public cleanupExpired(batchLimit: number = 200): number {
    const now = this.nowMs();
    let inspected = 0;
    let removed = 0;
    for (const [key, entry] of this.store.entries()) {
      if (inspected >= batchLimit) break;
      inspected += 1;
      if (entry.expiresAt <= now) {
        this.deleteEntry(key, entry, true);
        removed += 1;
      }
    }
    return removed;
  }

  public getStats(): {
    entries: number;
    bytes: number;
    maxEntries: number;
    maxBytes: number;
    evictions: number;
    expirations: number;
  } {
    return {
      entries: this.store.size,
      bytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
      expirations: this.expirations,
    };
  }

  private deleteEntry(key: string, entry: FallbackEntry, expired: boolean): void {
    this.store.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.byteSize);
    if (expired) this.expirations += 1;
  }
}

export class BoundedFallbackRateLimiter {
  private readonly buckets = new Map<string, { count: number; expiresAt: number }>();
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private evictions = 0;
  private expirations = 0;

  constructor(params: { maxEntries: number; nowMs?: () => number }) {
    this.maxEntries = Math.max(1, params.maxEntries);
    this.nowMs = params.nowMs ?? (() => Date.now());
  }

  public consume(
    key: string,
    maxRequests: number,
    windowSeconds: number
  ): { allowed: boolean; remaining: number; consistency: "local_instance_bounded" } {
    const now = this.nowMs();
    const safeWindow = Math.max(1, Math.floor(windowSeconds));
    const current = this.buckets.get(key);

    if (!current || current.expiresAt <= now) {
      if (current) {
        this.buckets.delete(key);
        this.expirations += 1;
      } else if (this.buckets.size >= this.maxEntries) {
        this.cleanupExpired(100);
        if (this.buckets.size >= this.maxEntries) {
          const oldest = this.buckets.keys().next().value;
          if (oldest !== undefined) {
            this.buckets.delete(oldest);
            this.evictions += 1;
          }
        }
      }
      this.buckets.set(key, { count: 1, expiresAt: now + safeWindow * 1000 });
      return {
        allowed: 1 <= maxRequests,
        remaining: Math.max(0, maxRequests - 1),
        consistency: "local_instance_bounded",
      };
    }

    current.count += 1;
    return {
      allowed: current.count <= maxRequests,
      remaining: Math.max(0, maxRequests - current.count),
      consistency: "local_instance_bounded",
    };
  }

  public cleanupExpired(batchLimit: number = 250): number {
    const now = this.nowMs();
    let inspected = 0;
    let removed = 0;
    for (const [k, v] of this.buckets.entries()) {
      if (inspected >= batchLimit) break;
      inspected += 1;
      if (v.expiresAt <= now) {
        this.buckets.delete(k);
        this.expirations += 1;
        removed += 1;
      }
    }
    return removed;
  }

  public getStats(): {
    entries: number;
    maxEntries: number;
    evictions: number;
    expirations: number;
  } {
    return {
      entries: this.buckets.size,
      maxEntries: this.maxEntries,
      evictions: this.evictions,
      expirations: this.expirations,
    };
  }
}

export type DbFallbackSource = "postgres" | "mongo";

export class FallbackBackpressureError extends Error {
  public readonly source: DbFallbackSource;
  constructor(source: DbFallbackSource, reason: string) {
    super(`DB fallback backpressure on ${source} (${reason})`);
    this.name = "FallbackBackpressureError";
    this.source = source;
  }
}

export interface DbSourceStats {
  calls: number;
  deduped: number;
  backpressureRejections: number;
  timeouts: number;
  errors: number;
}

export class DbFallbackProtector {
  private readonly maxConcurrency: number;
  private readonly maxQueue: number;
  private readonly timeoutMs: number;
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly stats: Record<DbFallbackSource, DbSourceStats> = {
    postgres: { calls: 0, deduped: 0, backpressureRejections: 0, timeouts: 0, errors: 0 },
    mongo: { calls: 0, deduped: 0, backpressureRejections: 0, timeouts: 0, errors: 0 },
  };

  constructor(params: { maxConcurrency: number; maxQueue: number; timeoutMs: number }) {
    this.maxConcurrency = Math.max(1, params.maxConcurrency);
    this.maxQueue = Math.max(0, params.maxQueue);
    this.timeoutMs = Math.max(50, params.timeoutMs);
  }

  public async execute<T>(
    source: DbFallbackSource,
    dedupeKey: string,
    work: () => Promise<T>
  ): Promise<T> {
    const flightKey = `${source}:${dedupeKey}`;
    const existing = this.inFlight.get(flightKey);
    if (existing) {
      this.stats[source].deduped += 1;
      return existing as Promise<T>;
    }

    const promise = this.runWithSlot(source, work).finally(() => {
      this.inFlight.delete(flightKey);
    });
    this.inFlight.set(flightKey, promise);
    return promise;
  }

  private async runWithSlot<T>(source: DbFallbackSource, work: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      if (this.queue.length >= this.maxQueue) {
        this.stats[source].backpressureRejections += 1;
        throw new FallbackBackpressureError(source, "queue_full");
      }
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }

    this.active += 1;
    this.stats[source].calls += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        work(),
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            this.stats[source].timeouts += 1;
            reject(new Error(`DB fallback timed out for ${source} after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
        }),
      ]);
    } catch (err) {
      this.stats[source].errors += 1;
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  public getStats(): {
    active: number;
    queued: number;
    inFlight: number;
    postgres: DbSourceStats;
    mongo: DbSourceStats;
  } {
    return {
      active: this.active,
      queued: this.queue.length,
      inFlight: this.inFlight.size,
      postgres: { ...this.stats.postgres },
      mongo: { ...this.stats.mongo },
    };
  }
}
