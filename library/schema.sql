-- MeowQuiz cloud library (spec 2.2). Additive-only migrations; portable SQL subset (TEXT ids,
-- INTEGER ms timestamps, no AUTOINCREMENT / triggers / SQLite-only types). F1 creates EVERY
-- table so F2 (lifecycle receivers) never edits this file.
CREATE TABLE IF NOT EXISTS accounts (
  sub TEXT PRIMARY KEY, gen TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  day INTEGER NOT NULL DEFAULT 0, commits_today INTEGER NOT NULL DEFAULT 0, uploads_today INTEGER NOT NULL DEFAULT 0,
  upload_bytes_today INTEGER NOT NULL DEFAULT 0, quiz_count INTEGER NOT NULL DEFAULT 0,
  doc_bytes INTEGER NOT NULL DEFAULT 0, media_bytes INTEGER NOT NULL DEFAULT 0, media_count INTEGER NOT NULL DEFAULT 0,
  tomb_floor_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS quizzes (
  sub TEXT NOT NULL, uid TEXT NOT NULL, rev INTEGER NOT NULL, content_hash TEXT, seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, deleted_at INTEGER,
  PRIMARY KEY (sub, uid), CHECK ((deleted_at IS NULL) = (content_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS q_seq ON quizzes (sub, seq);
CREATE TABLE IF NOT EXISTS revisions (
  sub TEXT NOT NULL, uid TEXT NOT NULL, rev INTEGER NOT NULL, content_hash TEXT NOT NULL, doc TEXT NOT NULL,
  refs TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (sub, uid, rev)
);
CREATE TABLE IF NOT EXISTS media (
  sub TEXT NOT NULL, name TEXT NOT NULL, sha256 TEXT NOT NULL, type TEXT NOT NULL, bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL, gc_at INTEGER, PRIMARY KEY (sub, name)
);
CREATE TABLE IF NOT EXISTS media_refs (
  sub TEXT NOT NULL, uid TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (sub, uid, name)
);
CREATE INDEX IF NOT EXISTS mr_name ON media_refs (sub, name);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, sub TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  idle_exp INTEGER NOT NULL, abs_exp INTEGER NOT NULL, auth_time INTEGER NOT NULL, refresh_enc TEXT NOT NULL,
  refresh_gen INTEGER NOT NULL, refresh_lease_until INTEGER, at_exp INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS s_sub ON sessions (sub);
CREATE TABLE IF NOT EXISTS pending_revocations (
  id TEXT PRIMARY KEY, refresh_enc TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL
);
-- Lifecycle (WP3 section 8.1). Written by F2; F1 only reads erased_subjects and the open wipe job.
CREATE TABLE IF NOT EXISTS erased_subjects (sub TEXT PRIMARY KEY, erased_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS lifecycle_inbox (jti TEXT PRIMARY KEY, kind TEXT NOT NULL, received_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS lifecycle_jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('purge', 'wipe')), sub TEXT NOT NULL,
  phase TEXT NOT NULL, cursor TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lj_sub ON lifecycle_jobs (sub);
CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);

-- Room media pins (design 2026-12-10 section 4.4). Additive. A live pin (until > now) protects a
-- library media object from GC while a connected room shows it; `until` is the backstop when the
-- room's own unpin is lost.
CREATE TABLE IF NOT EXISTS room_pins (
  room_id TEXT NOT NULL, sub TEXT NOT NULL, name TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (room_id, name)
);
CREATE INDEX IF NOT EXISTS rp_name ON room_pins (sub, name);

-- Lifecycle receiver (migration 0003, final number). See library/migrations/0003_lifecycle_receiver.sql.
-- NOT idempotent: the three ALTER ... ADD COLUMN below fail on a second run (SQLite has no IF NOT EXISTS for
-- columns). Apply to an empty database only; existing databases take the migration, once.
CREATE UNIQUE INDEX IF NOT EXISTS lj_one_purge ON lifecycle_jobs (sub) WHERE kind = 'purge';
CREATE TABLE IF NOT EXISTS lifecycle_revokes (
  sub TEXT PRIMARY KEY, revoked_before INTEGER NOT NULL, created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, parked_at INTEGER, done_at INTEGER
);
ALTER TABLE lifecycle_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lifecycle_jobs ADD COLUMN next_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lifecycle_jobs ADD COLUMN parked_at INTEGER;
