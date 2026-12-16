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

-- Public quiz library (migrations/0004_public.sql, appended verbatim; the lifecycle receiver 0003 block from PR 49 goes ABOVE this block, between 0002 and 0004).
-- Differences from the design text: pub_listings.themes (preview/terms without reading the doc),
-- pub_listings.report_weight + pub_reports.weight (weighted reports, no raw-count auto-hide),
-- pub_usage index pu_kh (per-caller daily cap; anonymous callers are keyed by an HMAC of the IP).
CREATE TABLE IF NOT EXISTS pub_publishers (
  sub TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
  day INTEGER NOT NULL DEFAULT 0,
  publishes_today INTEGER NOT NULL DEFAULT 0, opens_today INTEGER NOT NULL DEFAULT 0,
  reports_today INTEGER NOT NULL DEFAULT 0,
  live_count INTEGER NOT NULL DEFAULT 0, doc_bytes INTEGER NOT NULL DEFAULT 0, media_bytes INTEGER NOT NULL DEFAULT 0,
  strikes INTEGER NOT NULL DEFAULT 0, last_strike_at INTEGER, banned_until INTEGER, ban_at INTEGER
);
CREATE TABLE IF NOT EXISTS pub_listings (
  pid TEXT PRIMARY KEY,
  publisher_sub TEXT NOT NULL,
  src_uid TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','review','live','quarantined','removed','unpublished','erased','gone')),
  visibility TEXT NOT NULL CHECK (visibility IN ('public','unlisted')),
  title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL, language TEXT NOT NULL,
  credit TEXT,
  cur_ver INTEGER,
  meta_ver INTEGER NOT NULL DEFAULT 1,
  theme_count INTEGER NOT NULL DEFAULT 0, question_count INTEGER NOT NULL DEFAULT 0,
  themes TEXT NOT NULL DEFAULT '[]',
  has_media INTEGER NOT NULL DEFAULT 0,
  plays INTEGER NOT NULL DEFAULT 0, copies INTEGER NOT NULL DEFAULT 0,
  open_reports INTEGER NOT NULL DEFAULT 0, report_weight INTEGER NOT NULL DEFAULT 0, hold INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  appeal TEXT, appeal_at INTEGER,
  purge_after INTEGER, prev_state TEXT,
  created_at INTEGER NOT NULL, published_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pl_sub ON pub_listings (publisher_sub);
CREATE UNIQUE INDEX IF NOT EXISTS pl_src ON pub_listings (publisher_sub, src_uid)
  WHERE state IN ('pending','review','live','quarantined');
CREATE INDEX IF NOT EXISTS pl_new ON pub_listings (published_at, pid) WHERE state = 'live' AND visibility = 'public';
CREATE INDEX IF NOT EXISTS pl_cat ON pub_listings (category, published_at, pid) WHERE state = 'live' AND visibility = 'public';
CREATE INDEX IF NOT EXISTS pl_lang ON pub_listings (language, published_at, pid) WHERE state = 'live' AND visibility = 'public';
CREATE INDEX IF NOT EXISTS pl_sweep ON pub_listings (purge_after) WHERE purge_after IS NOT NULL;
CREATE INDEX IF NOT EXISTS pl_queue ON pub_listings (open_reports, updated_at) WHERE open_reports > 0;
CREATE TABLE IF NOT EXISTS pub_versions (
  pid TEXT NOT NULL, ver INTEGER NOT NULL, src_rev INTEGER NOT NULL,
  content_hash TEXT NOT NULL, fp TEXT NOT NULL DEFAULT '', doc TEXT NOT NULL, refs TEXT NOT NULL, bytes INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('copying','ready','failed','retired')),
  created_at INTEGER NOT NULL, PRIMARY KEY (pid, ver)
);
CREATE INDEX IF NOT EXISTS pv_fp ON pub_versions (fp) WHERE fp <> '';
-- Canonical content fingerprints (hash only, no content, no subject) that may not be published again:
-- 'deny' = moderator denylist, 'takedown' = left behind when a removed listing's content is purged.
CREATE TABLE IF NOT EXISTS pub_fp_deny (
  fp TEXT PRIMARY KEY, pid TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('deny','takedown')), at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pub_media (
  pid TEXT NOT NULL, ver INTEGER NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL,
  copied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (pid, ver, name)
);
CREATE TABLE IF NOT EXISTS pub_terms (
  term TEXT NOT NULL, pid TEXT NOT NULL, PRIMARY KEY (term, pid)
);
CREATE INDEX IF NOT EXISTS pt_pid ON pub_terms (pid);
CREATE TABLE IF NOT EXISTS pub_usage (
  pid TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('play','copy')), kh TEXT NOT NULL, day INTEGER NOT NULL,
  PRIMARY KEY (pid, kind, kh, day)
);
CREATE INDEX IF NOT EXISTS pu_kh ON pub_usage (kh, day);
CREATE TABLE IF NOT EXISTS pub_reports (
  id TEXT PRIMARY KEY, pid TEXT NOT NULL, ver INTEGER NOT NULL, reporter_kh TEXT NOT NULL,
  category TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', weight INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('open','dismissed','actioned')),
  created_at INTEGER NOT NULL, closed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS pr_one ON pub_reports (pid, reporter_kh) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS pr_pid ON pub_reports (pid);
CREATE INDEX IF NOT EXISTS pr_kh ON pub_reports (reporter_kh);
CREATE TABLE IF NOT EXISTS pub_roles (sub TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('moderator','admin')),
  added_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pub_mod_log (
  id TEXT PRIMARY KEY, pid TEXT NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL, ref TEXT,
  actor_kh TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pml_pid ON pub_mod_log (pid);
CREATE INDEX IF NOT EXISTS pml_actor ON pub_mod_log (actor_kh);

-- D1 hot-path indexes (migrations/0005_d1_indexes.sql, appended verbatim).
CREATE INDEX IF NOT EXISTS idx_pub_usage_day ON pub_usage (day);
CREATE INDEX IF NOT EXISTS idx_pub_versions_state_created ON pub_versions (state, created_at)
  WHERE state = 'copying' OR state IN ('retired', 'failed');
CREATE INDEX IF NOT EXISTS idx_pub_reports_closed ON pub_reports (closed_at) WHERE status <> 'open';
CREATE INDEX IF NOT EXISTS idx_pub_fp_deny_kind_at ON pub_fp_deny (kind, at);
CREATE INDEX IF NOT EXISTS idx_pub_mod_log_at ON pub_mod_log (at);
CREATE INDEX IF NOT EXISTS idx_pub_terms_pid_term ON pub_terms (pid, term);
CREATE INDEX IF NOT EXISTS idx_pending_revocations_next ON pending_revocations (next_at);
CREATE INDEX IF NOT EXISTS idx_sessions_abs_exp ON sessions (abs_exp);
CREATE INDEX IF NOT EXISTS idx_lifecycle_inbox_received ON lifecycle_inbox (received_at);
CREATE INDEX IF NOT EXISTS idx_lifecycle_jobs_due
  ON lifecycle_jobs (next_at, updated_at) WHERE kind = 'purge' AND phase <> 'done';
CREATE INDEX IF NOT EXISTS idx_lifecycle_jobs_done
  ON lifecycle_jobs (updated_at) WHERE kind = 'purge' AND phase = 'done';
CREATE INDEX IF NOT EXISTS idx_lifecycle_revokes_due
  ON lifecycle_revokes (next_at, attempts, created_at) WHERE done_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_lifecycle_revokes_done
  ON lifecycle_revokes (done_at) WHERE done_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quizzes_deleted
  ON quizzes (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quizzes_sub_deleted
  ON quizzes (sub, deleted_at, seq) WHERE deleted_at IS NOT NULL;
