-- Parity schema for all 14 aloo_core tables (with origin_shard_id on BIGSERIAL tables and owner_user_id on idempotency_keys)
CREATE TABLE IF NOT EXISTS users (
  user_id BIGINT PRIMARY KEY,
  first_name TEXT,
  balance BIGINT NOT NULL DEFAULT 1000,
  ammo INTEGER NOT NULL DEFAULT 0,
  kills INTEGER NOT NULL DEFAULT 0,
  is_alive SMALLINT NOT NULL DEFAULT 1,
  protected_until BIGINT NOT NULL DEFAULT 0,
  last_daily BIGINT NOT NULL DEFAULT 0,
  gender TEXT,
  profession TEXT,
  last_work_at BIGINT NOT NULL DEFAULT 0,
  last_job_change_at BIGINT NOT NULL DEFAULT 0,
  last_freelance_at BIGINT NOT NULL DEFAULT 0,
  last_delivery_at BIGINT NOT NULL DEFAULT 0,
  daily_active_earned BIGINT NOT NULL DEFAULT 0,
  daily_active_date TEXT,
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
  updated_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
);
CREATE INDEX IF NOT EXISTS idx_users_balance_desc ON users (balance DESC);

CREATE TABLE IF NOT EXISTS inventory (
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  item_name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_name)
);

CREATE TABLE IF NOT EXISTS admins (
  chat_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT 'Admin',
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS saved_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
);

CREATE TABLE IF NOT EXISTS economy_transactions (
  id BIGSERIAL PRIMARY KEY,
  origin_shard_id INTEGER NOT NULL DEFAULT 0,
  user_id BIGINT NOT NULL,
  tx_type TEXT NOT NULL,
  amount BIGINT NOT NULL,
  balance_before BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  reference_id TEXT,
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
);
CREATE INDEX IF NOT EXISTS idx_econ_tx_user ON economy_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_economy_transactions_reference_id ON economy_transactions (reference_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  owner_user_id BIGINT,
  operation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_owner ON idempotency_keys (owner_user_id);

CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  origin_shard_id INTEGER NOT NULL DEFAULT 0,
  event_type TEXT NOT NULL,
  aggregate_id TEXT,
  idempotency_key TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'processed', 'failed', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
  last_error TEXT,
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
  processed_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_events_idempotency_key
  ON outbox_events (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_outbox_events_pending
  ON outbox_events (status, next_attempt_at, id) WHERE status IN ('pending', 'failed');

CREATE TABLE IF NOT EXISTS delivery_orders (
  order_id TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  delivery_type TEXT NOT NULL,
  title TEXT NOT NULL,
  destination TEXT NOT NULL,
  base_reward BIGINT NOT NULL,
  vehicle_bonus BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'offered',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  completed_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_delivery_orders_user_status
  ON delivery_orders (user_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS freelance_tasks (
  task_id TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  reward BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  completed_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_freelance_tasks_user_status
  ON freelance_tasks (user_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS mission_progress (
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  period_type TEXT NOT NULL,
  period_key TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  target INTEGER NOT NULL,
  reward BIGINT NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, period_type, period_key, mission_id)
);
CREATE INDEX IF NOT EXISTS idx_mission_progress_lookup
  ON mission_progress (user_id, period_type, period_key);

CREATE TABLE IF NOT EXISTS user_businesses (
  id BIGSERIAL PRIMARY KEY,
  origin_shard_id INTEGER NOT NULL DEFAULT 0,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  business_type TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  last_collected_at BIGINT NOT NULL,
  total_earned BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_businesses_user ON user_businesses (user_id);

CREATE TABLE IF NOT EXISTS user_properties (
  id BIGSERIAL PRIMARY KEY,
  origin_shard_id INTEGER NOT NULL DEFAULT 0,
  user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  property_type TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  last_rent_collected_at BIGINT NOT NULL,
  total_rent_earned BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_properties_user ON user_properties (user_id);

CREATE TABLE IF NOT EXISTS bank_accounts (
  user_id BIGINT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  balance BIGINT NOT NULL DEFAULT 0,
  last_interest_at BIGINT NOT NULL,
  total_interest_earned BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  origin_shard_id INTEGER NOT NULL DEFAULT 0,
  owner_id BIGINT NOT NULL,
  target_user_id BIGINT NOT NULL,
  action TEXT NOT NULL,
  amount BIGINT,
  before_value TEXT,
  after_value TEXT,
  reference_id TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_audit_logs_target
  ON owner_audit_logs (target_user_id, created_at DESC);
