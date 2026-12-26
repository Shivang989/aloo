CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  aggregate_id TEXT,
  idempotency_key TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::bigint),
  last_error TEXT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::bigint),
  processed_at BIGINT
);

ALTER TABLE outbox_events
  ADD COLUMN IF NOT EXISTS aggregate_id TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::bigint),
  ADD COLUMN IF NOT EXISTS last_error TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'outbox_events_status_check'
      AND conrelid = 'outbox_events'::regclass
  ) THEN
    ALTER TABLE outbox_events
      ADD CONSTRAINT outbox_events_status_check
      CHECK (status IN ('pending', 'processing', 'processed', 'failed', 'dead_letter'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_events_idempotency_key
  ON outbox_events (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending
  ON outbox_events (status, next_attempt_at, id)
  WHERE status IN ('pending', 'failed');
