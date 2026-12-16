import type { D1Like, D1Stmt } from "../d1";
import { stmt, type PublicLibrary } from "./core";
import { putLedger } from "./ledger";
import { PUB_LIMITS as L } from "./protocol";

/**
 * Phase A statement builders for the account lifecycle (design section 7). Pure builders: the receiver
 * appends `eraseStatements` to its Phase A batch and the purge job (`sweepD1`) repeats them, both with the
 * RAW sub. `erased_subjects` holds only `v1:HMAC(sub)`, so the cron CANNOT enumerate erased accounts from it;
 * the raw sub survives only in `lifecycle_jobs` (a purge job row, kept 30 d after it is done), and
 * `reconcilePublic` walks those rows to re-apply the cascade (self-healing for a skipped or failed cascade).
 */
export function eraseStatements(
  d1: D1Like,
  sub: string,
  /** kh of `sub`; `null` = no `PUB_KEY_SECRET`: only the sub-keyed statements (the cron adds the kh-keyed ones later). */
  kh: string | null,
  now: number,
  /** kh of `sub:<sub>`: usage rows keyed by sub in allowlist mode (M4). */
  subKh = kh,
): D1Stmt[] {
  if (!sub) throw new Error("empty sub");
  const s = (sql: string, ...v: unknown[]) => stmt(d1, sql, ...v);
  return [
    s(
      "DELETE FROM pub_terms WHERE pid IN (SELECT pid FROM pub_listings WHERE publisher_sub = ?)",
      sub,
    ),
    // Unserved immediately; identity cleared at once. A held row is kept (evidence) but unlinked.
    s(
      `UPDATE pub_listings SET state = 'erased', publisher_sub = '', src_uid = '', purge_after = ?, updated_at = ?
       WHERE publisher_sub = ? AND hold = 0 AND state NOT IN ('gone','erased')`,
      now,
      now,
      sub,
    ),
    s(
      "UPDATE pub_listings SET publisher_sub = '', src_uid = '', updated_at = ? WHERE publisher_sub = ? AND hold = 1",
      now,
      sub,
    ),
    s("DELETE FROM pub_publishers WHERE sub = ?", sub),
    s("DELETE FROM pub_roles WHERE sub = ?", sub),
    ...(kh === null || subKh === null ? [] : khStatements(d1, kh, subKh)),
  ];
}

/** The pseudonymous (kh-keyed) part of the erase cascade. */
function khStatements(d1: D1Like, kh: string, subKh: string): D1Stmt[] {
  const s = (sql: string, ...v: unknown[]) => stmt(d1, sql, ...v);
  return [
    // Reporter: decrement first, then delete (never re-label: pr_one would collide).
    s(
      `UPDATE pub_listings SET
         open_reports = MAX(0, open_reports - (SELECT COUNT(*) FROM pub_reports r WHERE r.pid = pub_listings.pid AND r.reporter_kh = ? AND r.status = 'open')),
         report_weight = MAX(0, report_weight - (SELECT COALESCE(SUM(r.weight), 0) FROM pub_reports r WHERE r.pid = pub_listings.pid AND r.reporter_kh = ? AND r.status = 'open'))
       WHERE pid IN (SELECT pid FROM pub_reports WHERE reporter_kh = ? AND status = 'open')`,
      kh,
      kh,
      kh,
    ),
    s("DELETE FROM pub_reports WHERE reporter_kh = ?", kh),
    s("DELETE FROM pub_usage WHERE kh IN (?, ?)", kh, subKh),
    // Pseudonymous alert rows (auto_review) must not outlive the account (m4).
    s("UPDATE pub_mod_log SET actor_kh = 'erased' WHERE actor_kh = ?", kh),
  ];
}

/** Library wipe (account kept): unpublish everything; `pub_publishers` stays so strikes/bans survive. */
export function wipeStatements(d1: D1Like, sub: string, now: number): D1Stmt[] {
  if (!sub) throw new Error("empty sub");
  const s = (sql: string, ...v: unknown[]) => stmt(d1, sql, ...v);
  return [
    s(
      "DELETE FROM pub_terms WHERE pid IN (SELECT pid FROM pub_listings WHERE publisher_sub = ?)",
      sub,
    ),
    s(
      `UPDATE pub_listings SET state = 'unpublished',
         purge_after = CASE WHEN open_reports > 0 OR hold = 1 OR state IN ('review','quarantined') THEN ? ELSE ? END, updated_at = ?
       WHERE publisher_sub = ? AND state IN ('pending','review','live','quarantined')`,
      now + L.unpublishedKeepMs,
      now,
      now,
      sub,
    ),
    s("UPDATE pub_publishers SET live_count = 0 WHERE sub = ?", sub),
  ];
}

/** Ledger entry for a wipe: one put listing every pid that will leave `live`/`review`/`quarantined`. */
export async function ledgerWipe(lib: PublicLibrary, sub: string, now: number): Promise<void> {
  const rows = (
    await stmt(
      lib.d.d1,
      "SELECT pid, updated_at FROM pub_listings WHERE publisher_sub = ? AND state IN ('pending','review','live','quarantined') LIMIT 50",
      sub,
    ).all<{ pid: string; updated_at: number }>()
  ).results;
  if (rows.length && lib.d.blob)
    await putLedger(
      lib.d.blob,
      {
        action: "wipe",
        at: now,
        to: "unpublished",
        pids: rows.map((r) => r.pid),
        from: ["pending", "review", "live", "quarantined"],
        base: Object.fromEntries(rows.map((r) => [r.pid, r.updated_at])),
        pa: now,
      },
      lib.d.randomHex(4),
    );
}

/** Purge jobs re-applied per run (one batch each). */
const PURGE_REAPPLY = 5;

/**
 * Cron reconcile (idempotent), under the shared cron budget (`take`). Walks purge jobs (open AND done, whatever
 * the job row still holds: the 30 d raw-sub record) forward by a watermark on `(updated_at, sub)` and re-applies
 * `eraseStatements`, so an erasure whose cascade was skipped (public library not configured at that time),
 * failed, or predates this code is healed from the job row. A job that is updated again later is simply
 * re-applied (idempotent). Then open WIPE jobs, which carry the raw sub too.
 *
 * LIMITS: it cannot see an erasure whose job row was already pruned (done and older than 30 d), and a database
 * restore is NOT healed by this walk unless the restore also brought the job rows back; see
 * docs/LIBRARY-DEPLOY.md (restore) and docs/PUBLIC-LIBRARY.md.
 *
 * GAP (P3 requirement): open WIPE jobs are only reconciled here, once an hour. The receiver's wipe
 * job must call `wipeStatements` (and `ledgerWipe` first) in its own Phase A batch.
 */
export async function reconcilePublic(
  lib: PublicLibrary,
  budget = 20,
  take: (n: number) => boolean = () => true,
): Promise<void> {
  const { d1, now } = lib.d;
  const t = now();
  // 2 reads + the watermark write: reserved up front, so a run never re-applies without being able to record it.
  if (!take(3)) return;
  const mark =
    (await stmt(d1, "SELECT v FROM state WHERE k = 'pub_purge_mark'").first<{ v: string }>())?.v ??
    "0:";
  const at = Number(mark.split(":")[0]);
  const after = mark.slice(mark.indexOf(":") + 1);
  const jobs = (
    await stmt(
      d1,
      `SELECT sub, updated_at FROM lifecycle_jobs WHERE kind = 'purge' AND sub <> ''
         AND (updated_at > ? OR (updated_at = ? AND sub > ?)) ORDER BY updated_at, sub LIMIT ?`,
      at,
      at,
      after,
      Math.min(budget, PURGE_REAPPLY),
    ).all<{ sub: string; updated_at: number }>()
  ).results;
  let last: { sub: string; updated_at: number } | undefined;
  for (const j of jobs) {
    if (!take(1)) break;
    await d1.batch(
      eraseStatements(d1, j.sub, await lib.d.khOf(j.sub), t, await lib.d.khOf(`sub:${j.sub}`)),
    );
    last = j;
  }
  if (last)
    await stmt(
      d1,
      "INSERT OR REPLACE INTO state (k, v) VALUES ('pub_purge_mark', ?)",
      `${last.updated_at}:${last.sub}`,
    ).run();
  if (!take(1)) return;
  const wipes = (
    await stmt(
      d1,
      "SELECT DISTINCT sub FROM lifecycle_jobs WHERE kind = 'wipe' AND phase <> 'done' ORDER BY updated_at LIMIT ?",
      Math.min(budget, PURGE_REAPPLY),
    ).all<{ sub: string }>()
  ).results.map((r) => r.sub);
  for (const sub of wipes) {
    // Without R2 there is no ledger put: read + wipe batch only.
    if (!sub || !take(lib.d.blob ? 3 : 2)) continue;
    await ledgerWipe(lib, sub, t);
    await d1.batch(wipeStatements(d1, sub, t));
  }
}
