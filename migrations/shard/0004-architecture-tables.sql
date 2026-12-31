-- Durable cross-shard saga state machine (rooted on initiating/from_user shard)
CREATE TABLE IF NOT EXISTS cross_shard_transfers (
  transfer_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  saga_type TEXT NOT NULL
    CHECK (saga_type IN ('transfer_money', 'rob_player', 'fire_shot', 'revive_player', 'gift_item')),
  from_user_id BIGINT NOT NULL,
  to_user_id BIGINT NOT NULL,
  from_shard_id INTEGER NOT NULL,
  to_shard_id INTEGER NOT NULL,
  amount BIGINT NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  state TEXT NOT NULL
    CHECK (state IN ('INITIATED', 'REMOTE_PENDING', 'COMPLETED', 'COMPENSATING', 'ROLLED_BACK', 'FAILED_MANUAL')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_cross_shard_transfers_retry
  ON cross_shard_transfers (state, next_attempt_at);

-- SeaweedFS object metadata registry (reuses PostgreSQL; no extra DB)
CREATE TABLE IF NOT EXISTS storage_objects (
  object_id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  storage_location TEXT NOT NULL,
  bucket TEXT,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  content_type TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  tier TEXT NOT NULL CHECK (tier IN ('primary', 'parent', 'promoting', 'demoting')),
  access_count_window BIGINT NOT NULL DEFAULT 0,
  last_access_at BIGINT,
  migration_status TEXT NOT NULL DEFAULT 'idle',
  telegram_archive_ref TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_storage_objects_owner ON storage_objects (owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_storage_objects_tier ON storage_objects (tier, last_access_at);

-- Dynamic Data Lifecycle Manager migration journal
CREATE TABLE IF NOT EXISTS ddlm_migrations (
  migration_id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  source_tier TEXT NOT NULL,
  target_tier TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  checksum_sha256 TEXT,
  row_count BIGINT,
  size_bytes BIGINT,
  state TEXT NOT NULL
    CHECK (state IN ('PENDING', 'COPYING', 'VERIFYING', 'CUTTING_OVER', 'COMPLETED', 'PRUNING', 'PRUNED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT,
  UNIQUE (entity_type, entity_id, version, target_tier)
);

-- Independent Telegram archive manifest (optional; losing archive never harms Primary/Parent)
CREATE TABLE IF NOT EXISTS archive_manifest (
  archive_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  chunk_total INTEGER NOT NULL DEFAULT 1,
  archive_type TEXT NOT NULL,
  source_name TEXT NOT NULL,
  version TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  chunk_sha256 TEXT NOT NULL,
  full_sha256 TEXT NOT NULL,
  encrypted SMALLINT NOT NULL DEFAULT 1,
  telegram_chat_id TEXT NOT NULL,
  telegram_message_id BIGINT NOT NULL,
  telegram_file_id TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (archive_id, chunk_index)
);
