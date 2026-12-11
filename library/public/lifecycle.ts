import type { D1Like, D1Stmt } from "../d1";
import { stmt, type PublicLibrary } from "./core";
import { putLedger } from "./ledger";
import { PUB_LIMITS as L } from "./protocol";

/**
 * Phase A statement builders for the account lifecycle (design section 7). Pure builders: the F2
 * receiver (not in this tree yet) appends them to its Phase A batch; `reconcilePublic` below runs
 * the same statements from the hourly cron for every erased/wiped subject, so a lost or late
 * receiver still converges (erased_subjects is the durable record).
 */
export function eraseStatements(
  d1: D1Like,
  sub: string,
  kh: string,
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
  if (rows.length)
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

/**
 * Cron reconcile (idempotent). NEW erasures first: a watermark on (erased_at, sub) walks forward, so a
 * fresh erasure is applied by the next run however many old ones exist; a small rotating backstop
 * (cursor by sub) re-applies old ones in case a row was inserted behind the watermark.
 *
 * GAP (P3 requirement): open WIPE jobs are only reconciled here, once an hour. The receiver's wipe
 * job must call `wipeStatements` (and `ledgerWipe` first) in its own Phase A batch.
 */
export async function reconcilePublic(lib: PublicLibrary, budget = 20): Promise<void> {
  const { d1, now } = lib.d;
  const t = now();
  const apply = async (sub: string): Promise<void> => {
    if (!sub) return;
    await d1.batch(
      eraseStatements(d1, sub, await lib.d.khOf(sub), t, await lib.d.khOf(`sub:${sub}`)),
    );
  };
  const mark =
    (await stmt(d1, "SELECT v FROM state WHERE k = 'pub_erase_mark'").first<{ v: string }>())?.v ??
    "0:";
  const at = Number(mark.split(":")[0]);
  const after = mark.slice(mark.indexOf(":") + 1);
  const fresh = (
    await stmt(
      d1,
      "SELECT sub, erased_at FROM erased_subjects WHERE erased_at > ? OR (erased_at = ? AND sub > ?) ORDER BY erased_at, sub LIMIT ?",
      at,
      at,
      after,
      budget,
    ).all<{ sub: string; erased_at: number }>()
  ).results;
  for (const r of fresh) await apply(r.sub);
  const last = fresh.at(-1);
  if (last)
    await stmt(
      d1,
      "INSERT OR REPLACE INTO state (k, v) VALUES ('pub_erase_mark', ?)",
      `${last.erased_at}:${last.sub}`,
    ).run();
  const cur =
    (await stmt(d1, "SELECT v FROM state WHERE k = 'pub_erase_cursor'").first<{ v: string }>())
      ?.v ?? "";
  const old = (
    await stmt(d1, "SELECT sub FROM erased_subjects WHERE sub > ? ORDER BY sub LIMIT 5", cur).all<{
      sub: string;
    }>()
  ).results.map((r) => r.sub);
  await stmt(
    d1,
    "INSERT OR REPLACE INTO state (k, v) VALUES ('pub_erase_cursor', ?)",
    old.length < 5 ? "" : (old.at(-1) ?? ""),
  ).run();
  for (const sub of old) await apply(sub);
  const wipes = (
    await stmt(
      d1,
      "SELECT DISTINCT sub FROM lifecycle_jobs WHERE kind = 'wipe' AND phase <> 'done' LIMIT ?",
      budget,
    ).all<{ sub: string }>()
  ).results.map((r) => r.sub);
  for (const sub of wipes) {
    if (!sub) continue;
    await ledgerWipe(lib, sub, t);
    await d1.batch(wipeStatements(d1, sub, t));
  }
}
