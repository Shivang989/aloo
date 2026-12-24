import { BotContext, CommandHandler } from "../../types/bot";
import {
  getOutboxStats,
  listDeadLetterEvents,
  replayDeadLetterEvent,
} from "../../database/outbox";
import { wakeOutboxWorker } from "../../workers/outbox-worker";
import { sendMessage } from "../../telegram/messages";
import { escapeHtml } from "../../ui/fancy-text";

const handleDlqStatus: CommandHandler = async (ctx: BotContext) => {
  if (ctx.userId !== ctx.env.OWNER_ID) {
    return;
  }

  const [stats, deadLetters] = await Promise.all([
    getOutboxStats(),
    listDeadLetterEvents(10),
  ]);

  const lines = [
    "<b>Outbox & DLQ Status</b>",
    `Pending: <code>${stats.pending}</code> | Processing: <code>${stats.processing}</code>`,
    `Failed (retrying): <code>${stats.failed}</code> | Processed: <code>${stats.processed}</code>`,
    `Dead-Letter: <code>${stats.dead_letter}</code>`,
  ];

  if (deadLetters.length > 0) {
    lines.push("", "<b>Recent Dead-Letter Events:</b>");
    for (const ev of deadLetters) {
      const errPreview = escapeHtml((ev.last_error || "unknown error").slice(0, 80));
      lines.push(
        `• #<code>${ev.id}</code> [<code>${escapeHtml(ev.event_type)}</code>] (${ev.attempts} attempts) — ${errPreview}`
      );
    }
    lines.push("", "Replay: <code>/dlq_replay &lt;id&gt;</code>");
  }

  await sendMessage(
    ctx.env.BOT_TOKEN,
    ctx.chatId,
    lines.join("\n"),
    undefined,
    ctx.message?.message_id
  );
};

const handleDlqReplay: CommandHandler = async (ctx: BotContext) => {
  if (ctx.userId !== ctx.env.OWNER_ID) {
    return;
  }

  const rawId = ctx.args[0]?.trim();
  const eventId = Number(rawId);
  if (!rawId || !Number.isInteger(eventId) || eventId <= 0) {
    await sendMessage(
      ctx.env.BOT_TOKEN,
      ctx.chatId,
      "Usage: <code>/dlq_replay &lt;event_id&gt;</code>",
      undefined,
      ctx.message?.message_id
    );
    return;
  }

  const replayed = await replayDeadLetterEvent(eventId);
  if (!replayed) {
    await sendMessage(
      ctx.env.BOT_TOKEN,
      ctx.chatId,
      `⚠️ Event #<code>${eventId}</code> was not found in <code>dead_letter</code>.`,
      undefined,
      ctx.message?.message_id
    );
    return;
  }

  await wakeOutboxWorker();
  await sendMessage(
    ctx.env.BOT_TOKEN,
    ctx.chatId,
    `✅ Re-queued dead-letter event #<code>${eventId}</code> as <code>pending</code>.`,
    undefined,
    ctx.message?.message_id
  );
};

export const dlqHandlers: Record<string, CommandHandler> = {
  "/dlq": handleDlqStatus,
  "/dlq_replay": handleDlqReplay,
};
