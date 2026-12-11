-- Lifecycle receiver (Auth back-channel logout + account-purged SET). Additive. PROVISIONAL number:
-- the orchestrator renumbers at integration. `lifecycle_jobs.kind` is CHECKed to purge|wipe (SQLite
-- cannot widen it), so a revoke's durable rooms delivery has its own table: one row per account,
-- `revoked_before` (ms) only grows, `done_at` NULL while the ROOMS delivery is outstanding.
-- `lj_one_purge`: at most one purge job per account (a re-delivered or restore-replayed purge
-- reopens the same row instead of racing a second one).
CREATE UNIQUE INDEX IF NOT EXISTS lj_one_purge ON lifecycle_jobs (sub) WHERE kind = 'purge';
CREATE TABLE IF NOT EXISTS lifecycle_revokes (
  sub TEXT PRIMARY KEY, revoked_before INTEGER NOT NULL, created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, done_at INTEGER
);
