export interface AccessRecord {
  entityKey: string;
  accessCountDelta: number;
  lastAccessAt: number;
}

export interface UsageSnapshot {
  entityKey: string;
  totalAccesses: number;
  lastAccessAt: number;
}

export class UsageTracker {
  private readonly pending = new Map<string, AccessRecord>();
  private readonly maxKeys: number;
  private readonly nowSec: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private droppedKeys = 0;

  constructor(params: { maxKeys?: number; nowSec?: () => number } = {}) {
    this.maxKeys = Math.max(1, Math.floor(params.maxKeys ?? 5_000));
    this.nowSec = params.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  public recordAccess(entityType: string, entityId: string, count: number = 1): void {
    const key = `${entityType}:${entityId}`;
    const now = this.nowSec();
    const delta = Math.max(1, Math.floor(count));
    const existing = this.pending.get(key);
    if (existing) {
      existing.accessCountDelta += delta;
      existing.lastAccessAt = Math.max(existing.lastAccessAt, now);
      // Refresh insertion order for approximate LRU bound
      this.pending.delete(key);
      this.pending.set(key, existing);
      return;
    }
    if (this.pending.size >= this.maxKeys) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) {
        this.pending.delete(oldest);
        this.droppedKeys += 1;
      }
    }
    this.pending.set(key, { entityKey: key, accessCountDelta: delta, lastAccessAt: now });
  }

  public peek(entityType: string, entityId: string): UsageSnapshot | null {
    const entry = this.pending.get(`${entityType}:${entityId}`);
    if (!entry) return null;
    return {
      entityKey: entry.entityKey,
      totalAccesses: entry.accessCountDelta,
      lastAccessAt: entry.lastAccessAt,
    };
  }

  public drainBatch(maxItems: number = 200): AccessRecord[] {
    const out: AccessRecord[] = [];
    for (const [key, rec] of this.pending.entries()) {
      if (out.length >= maxItems) break;
      out.push({ ...rec });
      this.pending.delete(key);
    }
    return out;
  }

  public async flush(
    persistFn: (batch: AccessRecord[]) => Promise<void>,
    maxItems: number = 200
  ): Promise<number> {
    const batch = this.drainBatch(maxItems);
    if (batch.length === 0) return 0;
    try {
      await persistFn(batch);
      return batch.length;
    } catch (err) {
      // Re-queue failed batch deltas within maxKeys cap
      for (const rec of batch) {
        const cur = this.pending.get(rec.entityKey);
        if (cur) {
          cur.accessCountDelta += rec.accessCountDelta;
          cur.lastAccessAt = Math.max(cur.lastAccessAt, rec.lastAccessAt);
        } else if (this.pending.size < this.maxKeys) {
          this.pending.set(rec.entityKey, rec);
        } else {
          this.droppedKeys += 1;
        }
      }
      throw err;
    }
  }

  public startPeriodicFlush(
    intervalMs: number,
    persistFn: (batch: AccessRecord[]) => Promise<void>
  ): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush(persistFn).catch(() => undefined);
    }, Math.max(1_000, intervalMs));
    this.timer.unref?.();
  }

  public stopPeriodicFlush(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  public getStats(): { pendingKeys: number; maxKeys: number; droppedKeys: number } {
    return {
      pendingKeys: this.pending.size,
      maxKeys: this.maxKeys,
      droppedKeys: this.droppedKeys,
    };
  }
}
