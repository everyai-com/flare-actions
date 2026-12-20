-- Runner presence: one row per `<host>/<seat>`, refreshed by
-- POST /v1/runners/heartbeat; state/disk_state remember the last alerted
-- state so the per-minute presence tick alerts once per change.
CREATE TABLE IF NOT EXISTS runner_presence (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  seat TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '',
  labels TEXT NOT NULL DEFAULT '[]',
  busy INTEGER NOT NULL DEFAULT 0,
  disk_low TEXT NOT NULL DEFAULT '[]',
  last_seen_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'up',
  disk_state TEXT NOT NULL DEFAULT 'ok',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runner_presence_host ON runner_presence(host);
CREATE TABLE IF NOT EXISTS runner_hosts (
  host TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'up'
);
