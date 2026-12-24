import type { PoolClient } from "pg";
import { getCoreDb } from "./index";

export type OutboxStatus = "pending" | "processing" | "processed" | "failed" | "dead_letter";

export interface OutboxEventRecord {
  id: number;
  event_type: string;
  aggregate_id: string | null;
  idempotency_key: string | null;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  processed_at: number | null;
}

export async function enqueueOutboxEvent(
  client: PoolClient,
  params: {
    eventType: string;
    payload: Record<string, unknown>;
    aggregateId?: string;
    idempotencyKey?: string;
  }
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const res = await client.query(
    `INSERT INTO outbox_events (
       event_type, aggregate_id, idempotency_key, payload, status, attempts, next_attempt_at, created_at
     )
     VALUES ($1, $2, $3, $4::jsonb, 'pending', 0, $5, $5)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      params.eventType,
      params.aggregateId ?? null,
      params.idempotencyKey ?? null,
      JSON.stringify(params.payload),
      now,
    ]
  );
  return res.rows.length > 0;
}

export async function claimPendingOutboxEvents(
  limit: number = 25
): Promise<OutboxEventRecord[]> {
  const now = Math.floor(Date.now() / 1000);
  const res = await getCoreDb().query(
    `WITH candidates AS (
       SELECT id
       FROM outbox_events
       WHERE status IN ('pending', 'failed')
         AND next_attempt_at <= $1
       ORDER BY next_attempt_at ASC, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     UPDATE outbox_events o
     SET status = 'processing',
         attempts = o.attempts + 1
     FROM candidates
     WHERE o.id = candidates.id
     RETURNING o.*`,
    [now, Math.max(1, Math.min(limit, 100))]
  );
  return res.rows as OutboxEventRecord[];
}

export async function markOutboxProcessed(eventId: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await getCoreDb().query(
    `UPDATE outbox_events
     SET status = 'processed', processed_at = $2, last_error = NULL
     WHERE id = $1`,
    [eventId, now]
  );
}

export async function markOutboxFailed(
  eventId: number,
  attempts: number,
  errorMessage: string,
  maxAttempts: number = 5
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const safeErr = errorMessage.slice(0, 500);
  if (attempts >= maxAttempts) {
    await getCoreDb().query(
      `UPDATE outbox_events
       SET status = 'dead_letter', last_error = $2
       WHERE id = $1`,
      [eventId, safeErr]
    );
    return;
  }
  const backoffSec = Math.min(300, Math.pow(2, attempts) * 5);
  await getCoreDb().query(
    `UPDATE outbox_events
     SET status = 'failed', next_attempt_at = $2, last_error = $3
     WHERE id = $1`,
    [eventId, now + backoffSec, safeErr]
  );
}

export interface OutboxStats {
  pending: number;
  processing: number;
  processed: number;
  failed: number;
  dead_letter: number;
}

export async function getOutboxStats(): Promise<OutboxStats> {
  const res = await getCoreDb().query(
    `SELECT status, COUNT(*)::int AS cnt
     FROM outbox_events
     GROUP BY status`
  );
  const stats: OutboxStats = {
    pending: 0,
    processing: 0,
    processed: 0,
    failed: 0,
    dead_letter: 0,
  };
  for (const row of res.rows) {
    const key = row.status as keyof OutboxStats;
    if (key in stats) {
      stats[key] = Number(row.cnt ?? 0);
    }
  }
  return stats;
}

export async function listDeadLetterEvents(
  limit: number = 10
): Promise<OutboxEventRecord[]> {
  const res = await getCoreDb().query(
    `SELECT *
     FROM outbox_events
     WHERE status = 'dead_letter'
     ORDER BY id DESC
     LIMIT $1`,
    [Math.max(1, Math.min(limit, 50))]
  );
  return res.rows as OutboxEventRecord[];
}

export async function replayDeadLetterEvent(eventId: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const res = await getCoreDb().query(
    `UPDATE outbox_events
     SET status = 'pending',
         attempts = 0,
         next_attempt_at = $2,
         last_error = NULL
     WHERE id = $1
       AND status = 'dead_letter'
     RETURNING id`,
    [eventId, now]
  );
  return res.rows.length > 0;
}
