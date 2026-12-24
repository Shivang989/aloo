import { describe, it, expect, vi, beforeEach } from "vitest";
import * as outboxDb from "../../src/database/outbox";
import * as messagesApi from "../../src/telegram/messages";
import * as outboxWorker from "../../src/workers/outbox-worker";
import { dlqHandlers } from "../../src/features/ops/dlq-commands";
import { BotContext } from "../../src/types/bot";
import { RuntimeEnv } from "../../src/types/environment";

const MOCK_ENV: RuntimeEnv = {
  BOT_TOKEN: "123456:TEST_TOKEN",
  OWNER_ID: 8210345021,
  CORE_DATABASE_URL: "postgres://localhost:5432/aloo_core",
  OPS_DATABASE_URL: "postgres://localhost:5432/aloo_ops",
  HEALTH_PORT: 3000,
};

function makeCtx(command: string, userId: number, args: string[] = []): BotContext {
  return {
    env: MOCK_ENV,
    update: { update_id: 9001 },
    message: {
      message_id: 5,
      from: { id: userId, first_name: "Owner" },
      chat: { id: userId, type: "private" },
      text: [command, ...args].join(" "),
    },
    chatId: userId,
    userId,
    text: [command, ...args].join(" "),
    command,
    args,
  };
}

describe("Batch 3: Durable Outbox Worker & DLQ Commands", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    outboxWorker.clearOutboxHandlers();
  });

  it("processes registered events, retries failing events, and never discards unhandled types", async () => {
    vi.spyOn(outboxDb, "claimPendingOutboxEvents").mockResolvedValue([
      {
        id: 1,
        event_type: "economy.notify",
        aggregate_id: "10",
        idempotency_key: "k1",
        payload: {},
        status: "processing",
        attempts: 1,
        next_attempt_at: 0,
        last_error: null,
        created_at: 0,
        processed_at: null,
      },
      {
        id: 2,
        event_type: "economy.fail",
        aggregate_id: "11",
        idempotency_key: "k2",
        payload: {},
        status: "processing",
        attempts: 5,
        next_attempt_at: 0,
        last_error: null,
        created_at: 0,
        processed_at: null,
      },
      {
        id: 3,
        event_type: "unknown.type",
        aggregate_id: "12",
        idempotency_key: "k3",
        payload: {},
        status: "processing",
        attempts: 1,
        next_attempt_at: 0,
        last_error: null,
        created_at: 0,
        processed_at: null,
      },
    ]);

    const okSpy = vi.spyOn(outboxDb, "markOutboxProcessed").mockResolvedValue();
    const failSpy = vi.spyOn(outboxDb, "markOutboxFailed").mockResolvedValue();

    outboxWorker.registerOutboxHandler("economy.notify", async () => {});
    outboxWorker.registerOutboxHandler("economy.fail", async () => {
      throw new Error("boom");
    });

    const summary = await outboxWorker.processOutboxBatch(10, 5);
    expect(summary).toEqual({ claimed: 3, processed: 1, failed: 2 });
    expect(okSpy).toHaveBeenCalledWith(1);
    expect(failSpy).toHaveBeenCalledWith(2, 5, "boom", 5);
    expect(failSpy).toHaveBeenCalledWith(
      3,
      1,
      "No handler registered for event_type=unknown.type",
      5
    );
  });

  it("ignores non-owners for /dlq and allows owner to inspect and replay", async () => {
    const sendSpy = vi
      .spyOn(messagesApi, "sendMessage")
      .mockResolvedValue({ ok: true, result: { message_id: 1 } });

    await dlqHandlers["/dlq"](makeCtx("/dlq", 9999));
    expect(sendSpy).not.toHaveBeenCalled();

    vi.spyOn(outboxDb, "getOutboxStats").mockResolvedValue({
      pending: 2,
      processing: 0,
      processed: 10,
      failed: 1,
      dead_letter: 1,
    });
    vi.spyOn(outboxDb, "listDeadLetterEvents").mockResolvedValue([
      {
        id: 7,
        event_type: "economy.notify",
        aggregate_id: "1",
        idempotency_key: "k7",
        payload: {},
        status: "dead_letter",
        attempts: 5,
        next_attempt_at: 0,
        last_error: "timeout",
        created_at: 0,
        processed_at: null,
      },
    ]);

    await dlqHandlers["/dlq"](makeCtx("/dlq", MOCK_ENV.OWNER_ID));
    expect(sendSpy.mock.calls[0][2]).toContain("Dead-Letter: <code>1</code>");
    expect(sendSpy.mock.calls[0][2]).toContain("#<code>7</code>");

    vi.spyOn(outboxDb, "replayDeadLetterEvent").mockResolvedValue(true);
    vi.spyOn(outboxWorker, "wakeOutboxWorker").mockResolvedValue();

    await dlqHandlers["/dlq_replay"](makeCtx("/dlq_replay", MOCK_ENV.OWNER_ID, ["7"]));
    expect(sendSpy.mock.calls[1][2]).toContain("Re-queued dead-letter event #<code>7</code>");
  });
});
