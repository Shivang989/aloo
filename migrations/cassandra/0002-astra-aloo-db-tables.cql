-- Target: Astra DB database "Aloodb", keyspace "aloo_db"
-- Do NOT add CREATE KEYSPACE here; Astra manages keyspace creation & replication (RF=3).
-- Apply via Astra DB CQL Console or DataStax CLI after selecting keyspace aloo_db.

CREATE TABLE IF NOT EXISTS aloo_db.economy_tx_by_user_month (
  user_id bigint,
  yyyymm int,
  created_at bigint,
  origin_shard_id int,
  tx_id bigint,
  tx_type text,
  amount bigint,
  balance_before bigint,
  balance_after bigint,
  reference_id text,
  payload_sha256 text,
  archived_at bigint,
  PRIMARY KEY ((user_id, yyyymm), created_at, origin_shard_id, tx_id)
) WITH CLUSTERING ORDER BY (created_at DESC, origin_shard_id ASC, tx_id DESC);

CREATE TABLE IF NOT EXISTS aloo_db.broadcast_logs_by_campaign (
  campaign_id text,
  day_bucket text,
  created_at bigint,
  origin_shard_id int,
  log_id bigint,
  destination_id bigint,
  event text,
  detail text,
  archived_at bigint,
  PRIMARY KEY ((campaign_id, day_bucket), created_at, origin_shard_id, log_id)
) WITH CLUSTERING ORDER BY (created_at DESC, origin_shard_id ASC, log_id DESC);

CREATE TABLE IF NOT EXISTS aloo_db.owner_audit_by_target_month (
  target_user_id bigint,
  yyyymm int,
  created_at bigint,
  origin_shard_id int,
  audit_id bigint,
  owner_id bigint,
  action text,
  amount bigint,
  before_value text,
  after_value text,
  reference_id text,
  archived_at bigint,
  PRIMARY KEY ((target_user_id, yyyymm), created_at, origin_shard_id, audit_id)
) WITH CLUSTERING ORDER BY (created_at DESC, origin_shard_id ASC, audit_id DESC);

CREATE TABLE IF NOT EXISTS aloo_db.app_events_by_day_type (
  event_date text,
  event_type text,
  event_ts bigint,
  event_id text,
  origin_shard_id int,
  entity_type text,
  entity_id text,
  payload_json text,
  PRIMARY KEY ((event_date, event_type), event_ts, event_id)
) WITH CLUSTERING ORDER BY (event_ts DESC, event_id DESC);

CREATE TABLE IF NOT EXISTS aloo_db.leaderboard_snapshots (
  board_type text,
  snapshot_date text,
  rank int,
  user_id bigint,
  first_name text,
  score bigint,
  captured_at bigint,
  partial boolean,
  PRIMARY KEY ((board_type, snapshot_date), rank, user_id)
) WITH CLUSTERING ORDER BY (rank ASC, user_id ASC);
