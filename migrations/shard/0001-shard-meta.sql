-- Stamp the singleton row separately per shard via provisioning/migration tooling:
-- INSERT INTO shard_meta (id, shard_id, family, routing_version, total_slots, created_at, updated_at)
-- VALUES (1, <SHARD_ID>, 'postgres', 'v1', 1024, <EPOCH>, <EPOCH>)
-- ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS shard_meta (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  shard_id INTEGER NOT NULL CHECK (shard_id >= 0),
  family TEXT NOT NULL DEFAULT 'postgres' CHECK (family = 'postgres'),
  routing_version TEXT NOT NULL DEFAULT 'v1',
  total_slots INTEGER NOT NULL DEFAULT 1024 CHECK (total_slots >= 1),
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT,
  updated_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT
);
