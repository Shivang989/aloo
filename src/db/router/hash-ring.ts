import crypto from "crypto";

export interface EntityKey {
  entityType: string;
  entityId: string | number | bigint;
}

export interface SlotRange {
  shardId: number;
  start: number;
  end: number; // inclusive
}

export const DEFAULT_ROUTING_VERSION = "v1";
export const DEFAULT_TOTAL_SLOTS = 1024;

function normalizeKeyPart(value: string | number | bigint, label: string): string {
  const s = String(value).trim();
  if (!s) {
    throw new Error(`Shard routing error: ${label} must be non-empty.`);
  }
  return s;
}

export function computeSlot(
  key: EntityKey,
  totalSlots: number = DEFAULT_TOTAL_SLOTS,
  routingVersion: string = DEFAULT_ROUTING_VERSION
): number {
  if (!Number.isInteger(totalSlots) || totalSlots < 1) {
    throw new Error(`Invalid totalSlots=${totalSlots}`);
  }
  const typePart = normalizeKeyPart(key.entityType, "entityType");
  const idPart = normalizeKeyPart(key.entityId, "entityId");
  const verPart = normalizeKeyPart(routingVersion, "routingVersion");

  const digest = crypto
    .createHash("sha256")
    .update(`${verPart}:${typePart}:${idPart}`, "utf8")
    .digest();

  const hash64 = digest.readBigUInt64BE(0);
  return Number(hash64 % BigInt(totalSlots));
}

export function buildContiguousSlotRanges(
  shardCount: number,
  totalSlots: number = DEFAULT_TOTAL_SLOTS
): SlotRange[] {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`Invalid shardCount=${shardCount}`);
  }
  if (!Number.isInteger(totalSlots) || totalSlots < shardCount) {
    throw new Error(`totalSlots=${totalSlots} must be >= shardCount=${shardCount}`);
  }

  const base = Math.floor(totalSlots / shardCount);
  const remainder = totalSlots % shardCount;
  const ranges: SlotRange[] = [];

  let cursor = 0;
  for (let shardId = 0; shardId < shardCount; shardId++) {
    const size = base + (shardId < remainder ? 1 : 0);
    ranges.push({ shardId, start: cursor, end: cursor + size - 1 });
    cursor += size;
  }
  return ranges;
}

export class ShardRouter {
  public readonly routingVersion: string;
  public readonly totalSlots: number;
  public readonly shardCount: number;
  public readonly controlShardId: number;
  private readonly slotToShard: Int32Array;

  constructor(params: {
    shardCount: number;
    totalSlots?: number;
    routingVersion?: string;
    controlShardId?: number;
    slotRanges?: SlotRange[];
  }) {
    this.routingVersion = normalizeKeyPart(
      params.routingVersion ?? DEFAULT_ROUTING_VERSION,
      "routingVersion"
    );
    this.totalSlots = params.totalSlots ?? DEFAULT_TOTAL_SLOTS;
    this.shardCount = params.shardCount;
    this.controlShardId = params.controlShardId ?? 0;

    if (!Number.isInteger(this.shardCount) || this.shardCount < 1) {
      throw new Error(`Invalid shardCount=${this.shardCount}`);
    }
    if (
      !Number.isInteger(this.controlShardId) ||
      this.controlShardId < 0 ||
      this.controlShardId >= this.shardCount
    ) {
      throw new Error(
        `Invalid controlShardId=${this.controlShardId} for shardCount=${this.shardCount}`
      );
    }

    const ranges =
      params.slotRanges ?? buildContiguousSlotRanges(this.shardCount, this.totalSlots);
    const table = new Int32Array(this.totalSlots).fill(-1);

    for (const r of ranges) {
      if (
        !Number.isInteger(r.shardId) ||
        r.shardId < 0 ||
        r.shardId >= this.shardCount
      ) {
        throw new Error(`Slot range references out-of-bounds shardId=${r.shardId}`);
      }
      if (
        !Number.isInteger(r.start) ||
        !Number.isInteger(r.end) ||
        r.start < 0 ||
        r.end >= this.totalSlots ||
        r.start > r.end
      ) {
        throw new Error(`Invalid slot range [${r.start}, ${r.end}]`);
      }
      for (let slot = r.start; slot <= r.end; slot++) {
        if (table[slot] !== -1) {
          throw new Error(`Overlapping slot assignment detected at slot=${slot}`);
        }
        table[slot] = r.shardId;
      }
    }

    for (let slot = 0; slot < this.totalSlots; slot++) {
      if (table[slot] === -1) {
        throw new Error(`Incomplete slot map: slot=${slot} is unassigned`);
      }
    }

    this.slotToShard = table;
  }

  public getSlot(key: EntityKey): number {
    return computeSlot(key, this.totalSlots, this.routingVersion);
  }

  public getShardId(key: EntityKey): number {
    return this.slotToShard[this.getSlot(key)];
  }

  public getControlShardId(): number {
    return this.controlShardId;
  }

  public computeDistribution(keys: EntityKey[]): number[] {
    const counts = new Array<number>(this.shardCount).fill(0);
    for (const key of keys) {
      counts[this.getShardId(key)] += 1;
    }
    return counts;
  }
}
