import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { newTestDb } from "./test-d1";
import { CLEANUP_SQL } from "./public/sweep";

const sqlText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");
const migrations = (): string[] =>
  readdirSync(new URL("./migrations", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .toSorted();

const indexDefs = (db: Database) =>
  db
    .query(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as { name: string; tbl_name: string; sql: string }[];

const plan = (db: Database, sql: string, ...values: unknown[]): string =>
  (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(values as never[])) as { detail: string }[])
    .map((r) => r.detail)
    .join("\n");

/** Production-like row mix for the EXPLAIN QUERY PLAN checks (no sqlite_stat1, like D1). */
function seed(db: Database, rows = 300): void {
  const p = (sql: string) => db.prepare(sql);
  const insert = {
    usage: p("INSERT INTO pub_usage (pid, kind, kh, day) VALUES (?, 'play', ?, ?)"),
    version: p(
      `INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at, fp)
       VALUES (?, 1, 1, 'h', '{}', '[]', 10, ?, ?, '')`,
    ),
    report: p(
      `INSERT INTO pub_reports (id, pid, ver, reporter_kh, category, detail, weight, status, created_at, closed_at)
       VALUES (?, ?, 1, ?, 'spam', '', 5, ?, ?, ?)`,
    ),
    deny: p("INSERT INTO pub_fp_deny (fp, pid, kind, at) VALUES (?, ?, ?, ?)"),
    log: p(
      "INSERT INTO pub_mod_log (id, pid, action, reason, ref, actor_kh, at) VALUES (?, ?, 'a', 'r', NULL, ?, ?)",
    ),
    term: p("INSERT INTO pub_terms (term, pid) VALUES (?, ?)"),
    session: p(
      "INSERT INTO sessions (id_hash, sub, created_at, last_seen, idle_exp, abs_exp, auth_time, refresh_enc, refresh_gen, refresh_lease_until, at_exp, revoked_at) VALUES (?, ?, 1, 1, 1, ?, 1, 'x', 0, NULL, 1, NULL)",
    ),
    revokePending: p(
      "INSERT INTO pending_revocations (id, refresh_enc, attempts, next_at) VALUES (?, 'x', 0, ?)",
    ),
    inbox: p("INSERT INTO lifecycle_inbox (jti, kind, received_at) VALUES (?, 'k', ?)"),
    job: p(
      "INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at, attempts, next_at, parked_at) VALUES (?, 'purge', ?, ?, 1, ?, 0, ?, NULL)",
    ),
    revoke: p(
      "INSERT INTO lifecycle_revokes (sub, revoked_before, created_at, attempts, next_at, parked_at, done_at) VALUES (?, 1, 1, 0, ?, NULL, ?)",
    ),
    quiz: p(
      "INSERT INTO quizzes (sub, uid, rev, content_hash, seq, updated_at, deleted_at) VALUES (?, ?, 1, ?, ?, 1, ?)",
    ),
    account: p("INSERT INTO accounts (sub, gen, created_at) VALUES (?, 'g', 1)"),
  };
  db.transaction(() => {
    for (let i = 0; i < rows; i++) {
      insert.usage.run(`p${i}`, `kh${i}`, 100 + (i % 50));
      insert.version.run(`p${i}`, i % 2 ? "ready" : "copying", i);
      insert.report.run(
        `r${i}`,
        `p${i}`,
        `kh${i}`,
        i % 3 ? "dismissed" : "open",
        i,
        i % 3 ? i : null,
      );
      insert.deny.run(`fp${i}`, `p${i}`, i % 2 ? "takedown" : "deny", i);
      insert.log.run(`m${i}`, `p${i}`, `kh${i}`, i);
      insert.term.run(`term${i}`, `p${i}`);
      insert.session.run(`s${i}`, `sub${i}`, 1000 + i);
      insert.revokePending.run(`pr${i}`, 1000 + i);
      insert.inbox.run(`j${i}`, 1000 + i);
      insert.job.run(`lj${i}`, `sub${i}`, i % 2 ? "done" : "d1", 1000 + i, 1000 + i);
      insert.revoke.run(`sub${i}`, 1000 + i, i % 2 ? 1 + i : null);
      insert.quiz.run(`sub${i}`, `q${i}`, i % 2 ? `h${i}` : null, i, i % 2 ? null : 1000 + i);
      insert.account.run(`sub${i}`);
    }
  })();
}

describe("D1 migration 0005 and query plans", () => {
  test("migrations 0001..0005 apply on a fresh database and match schema.sql; 0005 is re-runnable", () => {
    const files = migrations();
    expect(files.at(-1)).toBe("0005_d1_indexes.sql");
    const migrated = new Database(":memory:");
    for (const f of files) migrated.exec(sqlText(`./migrations/${f}`));
    // CREATE INDEX IF NOT EXISTS: applying 0005 again is a no-op.
    migrated.exec(sqlText("./migrations/0005_d1_indexes.sql"));
    const fresh = new Database(":memory:");
    fresh.exec(sqlText("./schema.sql"));
    const normalize = (rows: ReturnType<typeof indexDefs>) =>
      rows.map((r) => ({ ...r, sql: r.sql.replace(/\s+/g, " ").trim() }));
    expect(normalize(indexDefs(migrated))).toEqual(normalize(indexDefs(fresh)));
    const names = indexDefs(fresh).map((r) => r.name);
    for (const name of [
      "idx_pub_usage_day",
      "idx_pub_versions_state_created",
      "idx_pub_reports_closed",
      "idx_pub_fp_deny_kind_at",
      "idx_pub_mod_log_at",
      "idx_pub_terms_pid_term",
      "idx_pending_revocations_next",
      "idx_sessions_abs_exp",
      "idx_lifecycle_inbox_received",
      "idx_lifecycle_jobs_due",
      "idx_lifecycle_jobs_done",
      "idx_lifecycle_revokes_due",
      "idx_lifecycle_revokes_done",
      "idx_quizzes_deleted",
      "idx_quizzes_sub_deleted",
    ])
      expect(names).toContain(name);
  });

  test("hot cleanup, due-list, tombstone and search queries use their indexes", () => {
    const { db } = newTestDb();
    seed(db);
    const cases: [string, string, unknown[], string[]][] = [
      [
        "pub_usage cleanup",
        CLEANUP_SQL.usage,
        [10],
        ["SEARCH pub_usage USING COVERING INDEX idx_pub_usage_day", "not:SCAN pub_usage"],
      ],
      [
        "pub_versions copying",
        "UPDATE pub_versions SET state = 'failed' WHERE state = 'copying' AND created_at < ?",
        [50],
        ["SEARCH pub_versions USING INDEX idx_pub_versions_state_created", "not:SCAN pub_versions"],
      ],
      [
        "pub_versions retired/failed",
        `SELECT v.pid, v.ver, COALESCE(l.has_media, 0) AS has_media FROM pub_versions v
           LEFT JOIN pub_listings l ON l.pid = v.pid WHERE v.state IN ('retired','failed') LIMIT ?`,
        [20],
        ["SEARCH v USING INDEX idx_pub_versions_state_created", "not:SCAN v"],
      ],
      [
        "pub_reports cleanup",
        CLEANUP_SQL.reports,
        [10],
        ["SEARCH pub_reports USING INDEX idx_pub_reports_closed", "not:SCAN pub_reports"],
      ],
      [
        "pub_fp_deny cleanup",
        CLEANUP_SQL.fpDeny,
        [10],
        ["SEARCH pub_fp_deny USING COVERING INDEX idx_pub_fp_deny_kind_at", "not:SCAN pub_fp_deny"],
      ],
      [
        "pub_mod_log cleanup",
        CLEANUP_SQL.modLog,
        [10],
        ["SEARCH pub_mod_log USING COVERING INDEX idx_pub_mod_log_at", "not:SCAN pub_mod_log"],
      ],
      [
        "pub_terms extra term EXISTS",
        `SELECT l.* FROM (SELECT DISTINCT pid FROM pub_terms WHERE term >= ? AND term < ? LIMIT ?) d
           CROSS JOIN pub_listings l ON l.pid = d.pid
           WHERE l.state = 'live' AND l.visibility = 'public'
             AND EXISTS (SELECT 1 FROM pub_terms t WHERE t.pid = l.pid AND t.term >= ? AND t.term < ?)
           LIMIT ?`,
        ["term1", "term1\u{10FFFF}", 1000, "term2", "term2\u{10FFFF}", 25],
        ["USING COVERING INDEX idx_pub_terms_pid_term", "pub_terms"],
      ],
      [
        "sessions expired",
        "DELETE FROM sessions WHERE abs_exp < ?",
        [1500],
        ["SEARCH sessions USING INDEX idx_sessions_abs_exp", "not:SCAN sessions"],
      ],
      [
        "pending revocations due",
        "SELECT id, refresh_enc, attempts FROM pending_revocations WHERE next_at <= ? ORDER BY next_at LIMIT ?",
        [1500, 20],
        [
          "SEARCH pending_revocations USING INDEX idx_pending_revocations_next",
          "not:SCAN pending_revocations",
        ],
      ],
      [
        "lifecycle inbox prune",
        "DELETE FROM lifecycle_inbox WHERE received_at < ?",
        [1500],
        [
          "SEARCH lifecycle_inbox USING INDEX idx_lifecycle_inbox_received",
          "not:SCAN lifecycle_inbox",
        ],
      ],
      [
        "lifecycle due purge jobs",
        "SELECT sub FROM lifecycle_jobs WHERE kind = 'purge' AND phase <> 'done' AND next_at <= ? ORDER BY updated_at LIMIT ?",
        [1500, 3],
        ["SEARCH lifecycle_jobs USING INDEX idx_lifecycle_jobs_due", "not:SCAN lifecycle_jobs"],
      ],
      [
        "lifecycle done purge jobs prune",
        "DELETE FROM lifecycle_jobs WHERE kind = 'purge' AND phase = 'done' AND updated_at < ?",
        [1500],
        ["SEARCH lifecycle_jobs USING INDEX idx_lifecycle_jobs_done", "not:SCAN lifecycle_jobs"],
      ],
      [
        "lifecycle due revokes",
        "SELECT sub FROM lifecycle_revokes WHERE done_at IS NULL AND next_at <= ? ORDER BY attempts, created_at LIMIT ?",
        [1500, 3],
        [
          "SEARCH lifecycle_revokes USING INDEX idx_lifecycle_revokes_due",
          "not:SCAN lifecycle_revokes",
        ],
      ],
      [
        "lifecycle done revokes prune",
        "DELETE FROM lifecycle_revokes WHERE done_at IS NOT NULL AND done_at < ?",
        [1500],
        [
          "SEARCH lifecycle_revokes USING INDEX idx_lifecycle_revokes_done",
          "not:SCAN lifecycle_revokes",
        ],
      ],
      [
        "quizzes tombstone prune",
        "DELETE FROM quizzes WHERE deleted_at IS NOT NULL AND deleted_at < ?",
        [1500],
        ["SEARCH quizzes USING INDEX idx_quizzes_deleted", "not:SCAN quizzes"],
      ],
      [
        "quizzes account tombstone floor",
        `UPDATE accounts SET tomb_floor_seq = CASE WHEN tomb_floor_seq > COALESCE((SELECT MAX(q.seq) FROM quizzes q
             WHERE q.sub = accounts.sub AND q.deleted_at IS NOT NULL AND q.deleted_at < ?1), 0)
           THEN tomb_floor_seq ELSE COALESCE((SELECT MAX(q.seq) FROM quizzes q
             WHERE q.sub = accounts.sub AND q.deleted_at IS NOT NULL AND q.deleted_at < ?1), 0) END
         WHERE EXISTS (SELECT 1 FROM quizzes q WHERE q.sub = accounts.sub
             AND q.deleted_at IS NOT NULL AND q.deleted_at < ?1)`,
        [1500],
        ["USING COVERING INDEX idx_quizzes_sub_deleted", "not:SEARCH q USING INDEX q_seq"],
      ],
    ];
    for (const [name, sql, values, want] of cases) {
      const detail = plan(db, sql, ...values);
      for (const part of want) {
        if (part.startsWith("not:"))
          expect(detail, `${name}: ${detail}`).not.toContain(part.slice(4));
        else expect(detail, `${name}: ${detail}`).toContain(part);
      }
    }
  });
});
