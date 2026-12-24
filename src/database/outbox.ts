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
