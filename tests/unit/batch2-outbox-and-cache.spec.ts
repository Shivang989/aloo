import { describe, it, expect, vi, beforeEach } from "vitest";
import { enqueueOutboxEvent, markOutboxFailed } from "../../src/database/outbox";
import * as dbIndex from "../../src/database/index";
import * as cache from "../../src/database/cache";
import * as usersDb from "../../src/database/users";
import { buildWorldRichestView } from "../../src/features/stats/leaderboard";
import { RuntimeEnv } from "../../src/types/environment";

const MOCK_ENV: RuntimeEnv = {
  BOT_TOKEN: "123456:TEST_TOKEN",
  OWNER_ID: 8210345021,
  CORE_DATABASE_URL: "postgres://localhost:5432/aloo_core",
  OPS_DATABASE_URL: "postgres://localhost:5432/aloo_ops",
  HEALTH_PORT: 3000,
};

describe("Batch 2: Transactional Outbox & Leaderboard Caching", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("enqueues outbox event idempotently inside a transaction client", async () => {
    const client: any = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ id: 1 }] })
        .mockResolvedValueOnce({ rows: [] }),
    };

    const first = await enqueueOutboxEvent(client, {
      eventType: "economy.kill_reward",
      aggregateId: "1001",
      idempotencyKey: "fire_upd_1",
      payload: { reward: 250 },
    });
    const duplicate = await enqueueOutboxEvent(client, {
      eventType: "economy.kill_reward",
      aggregateId: "1001",
      idempotencyKey: "fire_upd_1",
      payload: { reward: 250 },
    });

    expect(first).toBe(true);
    expect(duplicate).toBe(false);
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  it("moves outbox event to dead_letter when max attempts are reached", async () => {
    const querySpy = vi.fn().mockResolvedValue({ rows: [] });
    vi.spyOn(dbIndex, "getCoreDb").mockReturnValue({ query: querySpy } as any);

    await markOutboxFailed(42, 5, "downstream timeout", 5);
    expect(querySpy.mock.calls[0][0]).toContain("status = 'dead_letter'");
    expect(querySpy.mock.calls[0][1]).toEqual([42, "downstream timeout"]);

    await markOutboxFailed(43, 1, "transient error", 5);
    expect(querySpy.mock.calls[1][0]).toContain("status = 'failed'");
  });

  it("serves /top from cache on hit without querying PostgreSQL", async () => {
    const cachedView = {
      text: "🏆 cached",
      replyMarkup: { inline_keyboard: [[{ text: "🌍 World Top Net Worth", callback_data: "lb:net" }]] },
    };
    vi.spyOn(cache, "cacheGetJson").mockResolvedValueOnce(cachedView);
    const dbSpy = vi.spyOn(usersDb, "getTopPlayers");

    const res = await buildWorldRichestView(MOCK_ENV, -100123);
    expect(res).toEqual(cachedView);
    expect(dbSpy).not.toHaveBeenCalled();
  });
});
