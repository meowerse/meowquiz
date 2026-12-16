import { dayOf, stmt, type PublicLibrary } from "./core";
import { PUB_LIMITS as L } from "./protocol";
import { pruneLedger, readLedger } from "./ledger";

/** `bucket.delete([])` is unverified on real R2: never call it with nothing to delete. */
const deleteKeys = async (
  blob: { delete(keys: string[]): Promise<void> },
  keys: string[],
): Promise<void> => {
  if (keys.length > 0) await blob.delete(keys);
};

const DOC_SUB = (where: string): string =>
  `UPDATE state SET v = CAST(MAX(0, CAST(v AS INTEGER) - (SELECT COALESCE(SUM(bytes), 0) FROM pub_versions WHERE ${where})) AS TEXT) WHERE k = 'pub_doc_bytes'`;
const MEDIA_SUB = (where: string): string =>
  `UPDATE state SET v = CAST(MAX(0, CAST(v AS INTEGER) - (SELECT COALESCE(SUM(bytes), 0) FROM pub_media WHERE ${where})) AS TEXT) WHERE k = 'pub_media_bytes'`;

/**
 * Content purge for every listing with `purge_after <= now`, plus retired/failed versions.
 * ALWAYS R2 first, D1 rows last (a crash leaves a row pointing at a missing prefix, which retries;
 * never an unreferenced object). Counters subtract the bytes of the rows still present, in the
 * same batch that deletes them, so a replay subtracts 0 (also when the publisher row is gone).
 */
export async function publicSweep(
  lib: PublicLibrary,
  budget = 20,
  /** Cron subrequest budget (D1 call, R2 call = 1 each); `false` stops, the rest is due again next run. */
  take: (n: number) => boolean = () => true,
): Promise<number> {
  const { d1, blob, now } = lib.d;
  const t = now();
  let done = 0;
  const s = (sql: string, ...v: unknown[]) => stmt(d1, sql, ...v);
  // 2 updates + the due select, then the retired/failed select below.
  if (!take(3)) return 0;

  // Abandoned media copies (flag-off in v1, cheap to keep): copying > 24 h is failed, then swept below.
  await s(
    "UPDATE pub_versions SET state = 'failed' WHERE state = 'copying' AND created_at < ?",
    t - 24 * 3_600_000,
  ).run();

  // Evidence of an open case is never purged (Addendum 8): reports still open, or an appeal pending. Its
  // clock restarts every sweep, so the content goes one retention period after the case closes, not before.
  await s(
    `UPDATE pub_listings SET purge_after = ? WHERE purge_after IS NOT NULL AND purge_after <= ?
       AND state NOT IN ('gone','erased')
       AND (open_reports > 0 OR (appeal IS NOT NULL AND state IN ('removed','quarantined','review')))`,
    t + L.unpublishedKeepMs,
    t,
  ).run();

  const due = (
    await s(
      "SELECT pid, state, has_media FROM pub_listings WHERE purge_after IS NOT NULL AND purge_after <= ? ORDER BY purge_after LIMIT ?",
      t,
      budget,
    ).all<{ pid: string; state: string; has_media: number }>()
  ).results;
  for (const { pid, state, has_media } of due) {
    if (state === "gone") {
      if (!take(1)) return done;
      await s("DELETE FROM pub_listings WHERE pid = ? AND state = 'gone'", pid).run();
      done++;
      continue;
    }
    // Without a bucket a media row cannot be purged safely: keep it for a media deployment (and
    // fail closed in storageUncertain) without charging the cron budget for a skipped row.
    if (has_media === 1 && !blob) continue;
    // worst case per row: media list + media delete + one batch (a gone row is one delete)
    if (!take(has_media === 1 ? 3 : 1)) return done;
    // Held evidence is never swept before its own purge_after, which `due` already respects.
    if (has_media === 1 && blob) {
      await deleteKeys(blob, await blob.list(`pub/${pid}/`, 1000));
    }
    const tail =
      state === "erased"
        ? [s("DELETE FROM pub_listings WHERE pid = ? AND state = 'erased'", pid)]
        : [
            s(
              `UPDATE pub_listings SET state = 'gone', publisher_sub = '', src_uid = '', title = '', description = '', credit = NULL,
                 themes = '[]', cur_ver = NULL, appeal = NULL, reason = reason, hold = 0, open_reports = 0, report_weight = 0,
                 purge_after = ?, updated_at = ? WHERE pid = ? AND state NOT IN ('gone','erased')`,
              t + L.goneMs,
              t,
              pid,
            ),
          ];
    await d1.batch([
      // A taken-down listing leaves its content fingerprint (a hash, no content) so a copy stays refused.
      ...(state === "removed" || state === "quarantined"
        ? [
            s(
              `INSERT OR IGNORE INTO pub_fp_deny (fp, pid, kind, at)
               SELECT fp, pid, 'takedown', ? FROM pub_versions WHERE pid = ? AND fp <> '' AND state IN ('ready','retired')`,
              t,
              pid,
            ),
          ]
        : []),
      s(DOC_SUB("pid = ?"), pid),
      s(MEDIA_SUB("pid = ?"), pid),
      s(
        `UPDATE pub_publishers SET doc_bytes = MAX(0, doc_bytes - (SELECT COALESCE(SUM(bytes), 0) FROM pub_versions WHERE pid = ?)),
           media_bytes = MAX(0, media_bytes - (SELECT COALESCE(SUM(bytes), 0) FROM pub_media WHERE pid = ?))
         WHERE sub = (SELECT publisher_sub FROM pub_listings WHERE pid = ?) AND sub <> ''`,
        pid,
        pid,
        pid,
      ),
      s("DELETE FROM pub_media WHERE pid = ?", pid),
      s("DELETE FROM pub_versions WHERE pid = ?", pid),
      s("DELETE FROM pub_reports WHERE pid = ?", pid),
      s("DELETE FROM pub_usage WHERE pid = ?", pid),
      s("DELETE FROM pub_terms WHERE pid = ?", pid),
      ...tail,
    ]);
    done++;
  }

  // Retired (version swap) and failed versions of listings that stay.
  if (!take(1)) return done;
  const old = (
    await s(
      `SELECT v.pid, v.ver, COALESCE(l.has_media, 0) AS has_media FROM pub_versions v
         LEFT JOIN pub_listings l ON l.pid = v.pid WHERE v.state IN ('retired','failed') LIMIT ?`,
      budget,
    ).all<{ pid: string; ver: number; has_media: number }>()
  ).results;
  for (const { pid, ver, has_media } of old) {
    if (has_media === 1 && !blob) continue;
    if (!take(has_media === 1 ? 3 : 1)) return done;
    if (has_media === 1 && blob) {
      await deleteKeys(blob, await blob.list(`pub/${pid}/${ver}/`, 1000));
    }
    await d1.batch([
      s(DOC_SUB("pid = ? AND ver = ?"), pid, ver),
      s(MEDIA_SUB("pid = ? AND ver = ?"), pid, ver),
      s(
        `UPDATE pub_publishers SET doc_bytes = MAX(0, doc_bytes - (SELECT COALESCE(SUM(bytes), 0) FROM pub_versions WHERE pid = ? AND ver = ?))
         WHERE sub = (SELECT publisher_sub FROM pub_listings WHERE pid = ?) AND sub <> ''`,
        pid,
        ver,
        pid,
      ),
      s("DELETE FROM pub_media WHERE pid = ? AND ver = ?", pid, ver),
      s(
        "DELETE FROM pub_versions WHERE pid = ? AND ver = ? AND state IN ('retired','failed')",
        pid,
        ver,
      ),
    ]);
    done++;
  }
  return done;
}

/** Most ledger entries and review moves one run touches (the rest is picked up next hour). */
const REPLAY_ENTRIES = 5;
const REVIEW_MOVES = 5;
/** Rows one hourly housekeeping DELETE may remove per table; the rest waits for the next hour. */
export const CLEANUP_CHUNK = 1000;
/** Bounded indexed housekeeping statements (each uses the matching 0005 index; one batch per run). */
export const CLEANUP_SQL = {
  usage: `DELETE FROM pub_usage WHERE rowid IN (SELECT rowid FROM pub_usage WHERE day < ? LIMIT ${CLEANUP_CHUNK})`,
  reports: `DELETE FROM pub_reports WHERE rowid IN (SELECT rowid FROM pub_reports WHERE status <> 'open' AND closed_at IS NOT NULL AND closed_at < ? LIMIT ${CLEANUP_CHUNK})`,
  fpDeny: `DELETE FROM pub_fp_deny WHERE rowid IN (SELECT rowid FROM pub_fp_deny WHERE kind = 'takedown' AND at < ? LIMIT ${CLEANUP_CHUNK})`,
  modLog: `DELETE FROM pub_mod_log WHERE rowid IN (SELECT rowid FROM pub_mod_log WHERE at < ? LIMIT ${CLEANUP_CHUNK})`,
} as const;

/**
 * Hourly cron entry under the Worker's shared subrequest budget (`take(n)` = spend n calls, `false` = out).
 * Order is the priority: the content purge sweep first (it removes data that is due), then the weight check,
 * then housekeeping, and the bounded ledger replay LAST (only a restore aid; at most REPLAY_ENTRIES objects are
 * even downloaded). Erasure itself is not here: it runs in Phase A, the purge job and `reconcilePublic`. Every step
 * charges its worst case before it runs, so the run can never overspend; whatever did not fit resumes next hour.
 */
export async function publicCron(
  lib: PublicLibrary,
  take: (n: number) => boolean = () => true,
  rows = 20,
): Promise<void> {
  const t = lib.d.now();
  await publicSweep(lib, rows, take);
  // M3: any live row at/over the report weight goes to review (a failed ledger put never skips it).
  if (take(1)) {
    const heavy = await stmt(
      lib.d.d1,
      "SELECT pid FROM pub_listings WHERE state = 'live' AND report_weight >= ? LIMIT ?",
      L.reviewWeight,
      REVIEW_MOVES,
    ).all<{ pid: string }>();
    // read + ledger put + batch (+ a second read and batch when the ledger put fails and the move is retried without it)
    for (const { pid } of heavy.results) if (take(4)) await lib.moveToReview(pid, "cron");
  }
  const blob = lib.d.blob;
  if (blob) {
    if (!take(2)) return;
    await pruneLedger(blob, t);
  }
  if (!take(1)) return;
  // One batch = one subrequest; each DELETE is capped at CLEANUP_CHUNK rows (indexed rowid seek).
  await lib.d.d1.batch([
    stmt(lib.d.d1, CLEANUP_SQL.usage, dayOf(t) - 1),
    stmt(lib.d.d1, CLEANUP_SQL.reports, t - 90 * 86_400_000),
    // Takedown fingerprints are hash-only; they age out. Moderator denylist entries ('deny') stay.
    stmt(lib.d.d1, CLEANUP_SQL.fpDeny, t - 730 * 86_400_000),
    stmt(lib.d.d1, CLEANUP_SQL.modLog, t - 365 * 86_400_000),
  ]);
  if (!blob) return;
  // Last: it is only a restore aid and the next hour reads the same window again.
  let n = 0;
  // Each download is charged with the apply of its first pid (read + transition read + batch = 3).
  for (const e of await readLedger(blob, t, 2, take, REPLAY_ENTRIES, 4)) {
    // the download already paid for the first pid; a failed take leaves the budget spent, so never take(0)
    const extra = (e.ban ? 1 : 0) + 3 * Math.max(0, e.pids.length - 1);
    if (++n > REPLAY_ENTRIES || (extra > 0 && !take(extra))) break;
    await lib.applyLedger(e);
  }
}
