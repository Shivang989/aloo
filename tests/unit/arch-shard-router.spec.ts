import { describe, it, expect } from "vitest";
import { loadArchitectureConfig, validateShardedConfig } from "../../src/db/config";
import {
  ShardRouter,
  buildContiguousSlotRanges,
  computeSlot,
} from "../../src/db/router/hash-ring";
import {
  userKey,
  groupKey,
  campaignKey,
  redisKeys,
  shardWorkerKey,
} from "../../src/db/router/entity-keys";

describe("Architecture Step 3A: Config & Versioned Hash-Ring Router", () => {
  it("routes entity keys deterministically and distributes evenly across 8 shards", () => {
    const router = new ShardRouter({ shardCount: 8, totalSlots: 1024, routingVersion: "v1" });

    const s1 = router.getShardId(userKey(555111222));
    const s2 = router.getShardId(userKey(555111222));
    expect(s1).toBe(s2);
    expect(s1).toBeGreaterThanOrEqual(0);
    expect(s1).toBeLessThan(8);

    const sameSlot = computeSlot(groupKey(-100123456), 1024, "v1");
    expect(sameSlot).toBe(router.getSlot(groupKey(-100123456)));

    const sampleUsers = Array.from({ length: 8000 }, (_, i) => userKey(100000 + i));
    const counts = router.computeDistribution(sampleUsers);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(8000);
    for (const c of counts) {
      expect(c).toBeGreaterThan(850);
      expect(c).toBeLessThan(1150);
    }
  });

  it("rejects overlapping or incomplete slot maps and empty keys", () => {
    const valid = buildContiguousSlotRanges(8, 1024);
    expect(valid[0]).toEqual({ shardId: 0, start: 0, end: 127 });
    expect(valid[7]).toEqual({ shardId: 7, start: 896, end: 1023 });

    expect(() =>
      new ShardRouter({
        shardCount: 2,
        totalSlots: 4,
        slotRanges: [
          { shardId: 0, start: 0, end: 2 },
          { shardId: 1, start: 2, end: 3 },
        ],
      })
    ).toThrow(/Overlapping/);

    expect(() =>
      new ShardRouter({
        shardCount: 2,
        totalSlots: 4,
        slotRanges: [{ shardId: 0, start: 0, end: 2 }],
      })
    ).toThrow(/unassigned/);

    const router = new ShardRouter({ shardCount: 8 });
    expect(() => router.getShardId(campaignKey("   "))).toThrow(/non-empty/);
    expect(redisKeys.outboxLease(3)).toBe("worker:outbox:shard:3:lease");
    expect(shardWorkerKey(3)).toEqual({ entityType: "shard", entityId: 3 });
  });

  it("defaults to legacy mode and flags shared host:port endpoints in sharded mode", () => {
    const legacy = loadArchitectureConfig({});
    expect(legacy.routingMode).toBe("legacy");
    expect(validateShardedConfig(legacy)).toEqual([]);

    const badEnv: NodeJS.ProcessEnv = { ROUTING_MODE: "sharded_rw" };
    for (let i = 0; i < 8; i++) {
      // Simulates invalid Redis logical DB index usage on one server
      badEnv[`REDIS_SHARD_${i}_URL`] = `redis://127.0.0.1:6379/${i}`;
      badEnv[`MONGO_SHARD_${i}_URI`] = `mongodb://127.0.0.1:${27020 + i}/aloo_${i}`;
      badEnv[`PG_SHARD_${i}_URL`] = `postgresql://u:p@127.0.0.1:${15432 + i}/aloo_${i}`;
    }
    const badCfg = loadArchitectureConfig(badEnv);
    const issues = validateShardedConfig(badCfg);
    expect(issues.some((m) => m.includes("redis[1]") && m.includes("shares host:port"))).toBe(true);
    expect(issues.filter((m) => m.startsWith("mongo")).length).toBe(0);
    expect(issues.filter((m) => m.startsWith("postgres")).length).toBe(0);
  });
});
