import type { D1Like, D1Stmt } from "../d1";
import { stmt, dayOf, type PublicLibrary } from "./core";
import { putLedger } from "./ledger";
import { PUB_LIMITS as L } from "./protocol";

/**
 * Phase A statement builders for the account lifecycle (design section 7). Pure builders: the F2
 * receiver (not in this tree yet) appends them to its Phase A batch; `reconcilePublic` below runs
 * the same statements from the hourly cron for every erased/wiped subject, so a lost or late
 * receiver still converges (erased_subjects is the durable record).
 */
export function eraseStatements(d1: D1Like, sub: string, kh: string, now: number): D1Stmt[] {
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
    s("DELETE FROM pub_usage WHERE kh = ?", kh),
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
         purge_after = CASE WHEN open_reports > 0 OR hold = 1 THEN ? ELSE ? END, updated_at = ?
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
  const pids = (
    await stmt(
      lib.d.d1,
      "SELECT pid FROM pub_listings WHERE publisher_sub = ? AND state IN ('pending','review','live','quarantined') LIMIT 50",
      sub,
    ).all<{ pid: string }>()
  ).results.map((r) => r.pid);
  if (pids.length)
    await putLedger(
      lib.d.blob,
      { action: "wipe", at: now, to: "unpublished", pids, pa: now },
      lib.d.randomHex(4),
    );
}

/**
 * Cron reconcile (idempotent): re-apply Phase A for erased subjects (rotating cursor in `state`, 20 per
 * run) and the wipe unpublish for open wipe jobs. `ledgerWipe` is a no-op when nothing is left to unpublish.
 */
export async function reconcilePublic(lib: PublicLibrary, budget = 20): Promise<void> {
  const { d1, now } = lib.d;
  const t = now();
  const cur =
    (await stmt(d1, "SELECT v FROM state WHERE k = 'pub_erase_cursor'").first<{ v: string }>())
      ?.v ?? "";
  let subs = (
    await stmt(
      d1,
      "SELECT sub FROM erased_subjects WHERE sub > ? ORDER BY sub LIMIT ?",
      cur,
      budget,
    ).all<{ sub: string }>()
  ).results.map((r) => r.sub);
  await stmt(
    d1,
    "INSERT OR REPLACE INTO state (k, v) VALUES ('pub_erase_cursor', ?)",
    subs.length < budget ? "" : (subs.at(-1) ?? ""),
  ).run();
  for (const sub of subs) {
    if (!sub) continue;
    await d1.batch(eraseStatements(d1, sub, await lib.d.khOf(sub), t));
  }
  subs = (
    await stmt(
      d1,
      "SELECT DISTINCT sub FROM lifecycle_jobs WHERE kind = 'wipe' AND phase <> 'done' LIMIT ?",
      budget,
    ).all<{ sub: string }>()
  ).results.map((r) => r.sub);
  for (const sub of subs) {
    if (!sub) continue;
    await ledgerWipe(lib, sub, t);
    await d1.batch(wipeStatements(d1, sub, t));
  }
  void dayOf;
}
