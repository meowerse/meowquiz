-- D1 hot-path indexes (additive). Each index serves a cleanup, retention or due-list query
-- whose predicate does not start with an existing primary/index key; see docs/PUBLIC-LIBRARY.md
-- for the query-plan matrix and write-cost check.
--
-- Public library (library/public/sweep.ts, core.ts):
CREATE INDEX IF NOT EXISTS idx_pub_usage_day ON pub_usage (day);
CREATE INDEX IF NOT EXISTS idx_pub_versions_state_created ON pub_versions (state, created_at)
  WHERE state = 'copying' OR state IN ('retired', 'failed');
CREATE INDEX IF NOT EXISTS idx_pub_reports_closed ON pub_reports (closed_at) WHERE status <> 'open';
CREATE INDEX IF NOT EXISTS idx_pub_fp_deny_kind_at ON pub_fp_deny (kind, at);
CREATE INDEX IF NOT EXISTS idx_pub_mod_log_at ON pub_mod_log (at);
CREATE INDEX IF NOT EXISTS idx_pub_terms_pid_term ON pub_terms (pid, term);

-- Sessions and lifecycle jobs (library/bff/session-store.ts, library/lifecycle/jobs.ts):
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

-- Hourly tombstone prune (library/store-d1.ts):
CREATE INDEX IF NOT EXISTS idx_quizzes_deleted
  ON quizzes (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quizzes_sub_deleted
  ON quizzes (sub, deleted_at, seq) WHERE deleted_at IS NOT NULL;
