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
export async function publicSweep(lib: PublicLibrary, budget = 20): Promise<number> {
  const { d1, blob, now } = lib.d;
  const t = now();
  let done = 0;
  const s = (sql: string, ...v: unknown[]) => stmt(d1, sql, ...v);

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
      await s("DELETE FROM pub_listings WHERE pid = ? AND state = 'gone'", pid).run();
      done++;
      continue;
    }
    // Held evidence is never swept before its own purge_after, which `due` already respects.
    // Text-only listings own no R2 objects: no list, no delete (and never delete([]), unverified on R2).
    if (has_media === 1) await deleteKeys(blob, await blob.list(`pub/${pid}/`, 1000));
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
  const old = (
    await s(
      `SELECT v.pid, v.ver, COALESCE(l.has_media, 0) AS has_media FROM pub_versions v
         LEFT JOIN pub_listings l ON l.pid = v.pid WHERE v.state IN ('retired','failed') LIMIT ?`,
      budget,
    ).all<{ pid: string; ver: number; has_media: number }>()
  ).results;
  for (const { pid, ver, has_media } of old) {
    if (has_media === 1) await deleteKeys(blob, await blob.list(`pub/${pid}/${ver}/`, 1000));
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

/** Hourly cron entry: replay the ledger of this and the previous hour, sweep, prune old ledger hours and usage rows. */
export async function publicCron(lib: PublicLibrary): Promise<void> {
  const t = lib.d.now();
  for (const e of await readLedger(lib.d.blob, t, 2)) await lib.applyLedger(e);
  // M3: any live row at/over the report weight goes to review (a failed ledger put never skips it).
  const heavy = await stmt(
    lib.d.d1,
    "SELECT pid FROM pub_listings WHERE state = 'live' AND report_weight >= ? LIMIT 20",
    L.reviewWeight,
  ).all<{ pid: string }>();
  for (const { pid } of heavy.results) await lib.moveToReview(pid, "cron");
  await publicSweep(lib, 20);
  await pruneLedger(lib.d.blob, t);
  await stmt(lib.d.d1, "DELETE FROM pub_usage WHERE day < ?", dayOf(t) - 1).run();
  await stmt(
    lib.d.d1,
    "DELETE FROM pub_reports WHERE status <> 'open' AND closed_at IS NOT NULL AND closed_at < ?",
    t - 90 * 86_400_000,
  ).run();
  // Takedown fingerprints are hash-only; they age out. Moderator denylist entries ('deny') stay.
  await stmt(
    lib.d.d1,
    "DELETE FROM pub_fp_deny WHERE kind = 'takedown' AND at < ?",
    t - 730 * 86_400_000,
  ).run();
  await stmt(lib.d.d1, "DELETE FROM pub_mod_log WHERE at < ?", t - 365 * 86_400_000).run();
}
