-- Public quiz library (design 2026-12-10-public-quiz-library-contracts section 2 + Addendum 7).
-- Migration 0004 (0003 is the lifecycle receiver, PR 49). Additive only.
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
