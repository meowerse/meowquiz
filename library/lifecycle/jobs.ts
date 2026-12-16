import { accountPrefix, type BlobStore } from "../blob";
import type { D1Like, D1Stmt } from "../d1";
import { removeAccountRooms, type LifecycleDeps, type RoomsLifecycle } from "../lifecycle-rooms";

/**
 * Durable lifecycle jobs of the library receiver. A purge job (`lifecycle_jobs`, kind `purge`)
 * walks phases `r2` -> `d1` -> `settle` -> `done`; a revoke has one row in `lifecycle_revokes`.
 * Every step is idempotent and bounded, so the receiver request, the cron and a crash all resume
 * the same row. R2 is emptied BEFORE the D1 rows go (a failed R2 delete leaves the D1 trace and the
 * job open), and the rooms delivery is independent of both: a missing or failing `ROOMS` binding
 * never blocks erasure, but the job only reaches `done` once rooms succeeded (it stays open and
 * logs, counts only, on every retry). `cursor = 'rooms'` records the rooms delivery.
 */
export interface JobDeps {
  db: D1Like;
  blob: BlobStore | null;
  /** A binding or public key contradicts a never-provisioned deployment. */
  storageConflict?: boolean;
  textOnlyReceipt?: string;
  /** Service binding `ROOMS`; absent until the second deploy (see docs/LIBRARY-DEPLOY.md). */
  rooms?: RoomsLifecycle;
  deletePins(sub: string): Promise<void>;
  /** Public-library cascade for the RAW sub (`erased_subjects` is keyed, so it cannot be enumerated). Absent = public library off. */
  publicErase?(sub: string, now: number): Promise<D1Stmt[]>;
  now(): number;
}

/** Default per-run ceiling (the cron passes its own shared budget). */
const STEP_BUDGET = 20;
const CHUNK = 1000;
/**
 * `putMedia` writes R2 BEFORE its guarded D1 insert, so an upload in flight when the account was
 * erased can leave one object after the first sweep. The job finishes only after this much time and
 * a final prefix sweep (a request is long over by then).
 */
export const SETTLE_MS = 10 * 60_000;
// This receipt is provisioned once on a verified empty database, outside migrations.
// A D1 restore cannot restore the matching Worker secret after the move to R2.
// Public text listings/versions/mod-log are D1-only. Only media evidence and the R2 write marker
// contradict text-only, so a text-only deployment can publish and erase public text quizzes.
export const storageUncertain = (parameter: "?1" | "?4") => `NOT EXISTS (
            SELECT 1 FROM state WHERE k = 'text_only_receipt' AND length(v) = 43 AND v = ${parameter})
          OR EXISTS (SELECT 1 FROM state WHERE k = 'r2_used')
          OR EXISTS (SELECT 1 FROM accounts WHERE uploads_today <> 0 OR upload_bytes_today <> 0
                     OR media_count <> 0 OR media_bytes <> 0)
          OR EXISTS (SELECT 1 FROM revisions WHERE refs <> '[]')
          OR EXISTS (SELECT 1 FROM pub_versions WHERE refs <> '[]')
          OR EXISTS (SELECT 1 FROM pub_listings WHERE has_media <> 0)
          OR EXISTS (SELECT 1 FROM pub_publishers WHERE media_bytes <> 0)
          OR EXISTS (SELECT 1 FROM state WHERE k = 'pub_media_bytes' AND v <> '0')
          OR EXISTS (SELECT 1 FROM room_pins)
          OR EXISTS (SELECT 1 FROM media) OR EXISTS (SELECT 1 FROM media_refs)
          OR EXISTS (SELECT 1 FROM pub_media)`;
const CHILD_TABLES = ["media_refs", "revisions", "media", "quizzes", "room_pins"] as const;
const RETAIN_INBOX_MS = 8 * 86_400_000;
const RETAIN_DONE_MS = 30 * 86_400_000;

const fail = (what: string): void =>
  // oxlint-disable-next-line no-console -- a stuck lifecycle job must be visible; never a sub, token or key
  console.error(`lifecycle_job_failed ${what}`);

const roomsEnv = (d: JobDeps): LifecycleDeps => (d.rooms ? { ROOMS: d.rooms } : {});

/**
 * Operations (D1 queries, R2 calls, RPCs, fetches) one scheduled invocation may spend. ONE instance is
 * shared by the whole cron run; `scope(cap)` gives deletion/revocation work its own ceiling and the
 * housekeeping gets `remaining()` after it (Workers Free: 50 subrequests per invocation).
 */
export class Budget {
  protected left: number;
  constructor(n = STEP_BUDGET) {
    this.left = n;
  }
  take(n = 1): boolean {
    this.left -= n;
    return this.left >= 0;
  }
  remaining(): number {
    return Math.max(0, this.left);
  }
  /** A view that may spend at most `cap` of this budget (and never more than it has). */
  scope(cap: number): Budget {
    return new Scoped(this, cap);
  }
}

class Scoped extends Budget {
  private readonly parent: Budget;
  constructor(parent: Budget, cap: number) {
    super(cap);
    this.parent = parent;
  }
  override take(n = 1): boolean {
    return super.take(n) && this.parent.take(n);
  }
}

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 6 * 3_600_000;
/** Repeated failures: escalate (alertable log code, `parked_at`) but keep retrying, slower. */
export const PARK_AFTER = 14;
const PARKED_RETRY_MS = 24 * 3_600_000;

/** Bounded exponential backoff; a parked job retries daily. */
export const retryDelay = (attempts: number): number =>
  attempts >= PARK_AFTER
    ? PARKED_RETRY_MS
    : Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

const escalate = (what: string): void =>
  // oxlint-disable-next-line no-console -- the alertable code: counts only, never a sub
  console.error(`lifecycle_job_escalated ${what}`);

/** The CAS of `save` lost: another runner (a restore-replayed reopen) owns the job now. */
class Lost extends Error {}

/** Empties the account's R2 prefix. `true` = confirmed empty; `false` = budget spent, resume later. */
async function sweepR2(d: JobDeps, sub: string, budget: Budget): Promise<boolean> {
  if (d.blob === null) return true; // checked before any phase in purge()
  const prefix = await accountPrefix(sub);
  for (;;) {
    if (!budget.take()) return false;
    const keys = await d.blob.list(prefix, CHUNK);
    if (keys.length === 0) return true;
    if (!budget.take()) return false;
    await d.blob.delete(keys);
  }
}

/** Deletes the account's D1 rows in chunks, the `accounts` row last. `true` = everything gone. */
async function sweepD1(d: JobDeps, sub: string, budget: Budget): Promise<boolean> {
  // Public tables are keyed by the raw sub (publisher_sub / sub), not by `sub` of CHILD_TABLES: one idempotent batch.
  if (d.publicErase) {
    if (!budget.take()) return false;
    await d.db.batch(await d.publicErase(sub, d.now()));
  }
  for (const table of CHILD_TABLES) {
    for (;;) {
      if (!budget.take()) return false;
      const r = await d.db
        .prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE sub = ? LIMIT ${CHUNK})`,
        )
        .bind(sub)
        .run();
      if (r.meta.changes < CHUNK) break;
    }
  }
  if (!budget.take()) return false;
  await d.db.prepare("DELETE FROM accounts WHERE sub = ?").bind(sub).run();
  return true;
}

interface PurgeRow {
  id: string;
  phase: string;
  cursor: string | null;
  created_at: number;
  attempts: number;
}

/** Runs one purge job as far as the budget allows. Returns `true` when it is done (or absent). Never throws. */
export async function runPurge(d: JobDeps, sub: string, budget = new Budget()): Promise<boolean> {
  try {
    return await purge(d, sub, budget);
  } catch (e) {
    if (!(e instanceof Lost)) fail("purge");
    return false;
  }
}

async function purge(d: JobDeps, sub: string, budget: Budget): Promise<boolean> {
  if (!budget.take()) return false;
  const job = await d.db
    .prepare(
      "SELECT id, phase, cursor, created_at, attempts FROM lifecycle_jobs WHERE sub = ? AND kind = 'purge' AND phase <> 'done'",
    )
    .bind(sub)
    .first<PurgeRow>();
  if (!job) return true;
  let { phase, cursor } = job;
  // Compare-and-set on what this run started from: a purge replayed after a restore reopens the row
  // (phase r2, cursor NULL) and a slower runner must never write its stale progress over it.
  const save = async (next: string, nextCursor: string | null): Promise<void> => {
    if (!budget.take()) throw new Lost(); // out of subrequests: stop quietly, the sweeps are idempotent
    const r = await d.db
      .prepare(
        "UPDATE lifecycle_jobs SET phase = ?, cursor = ?, updated_at = ? WHERE id = ? AND phase = ? AND cursor IS ?",
      )
      .bind(next, nextCursor, d.now(), job.id, phase, cursor)
      .run();
    if (r.meta.changes !== 1) throw new Lost();
    phase = next;
    cursor = nextCursor;
  };
  let failed = false;
  try {
    // Rooms first and on its own: it is the urgent step, and it must not gate data erasure.
    if (cursor !== "rooms" && budget.take() && budget.take()) {
      let delivered = false;
      try {
        await removeAccountRooms(roomsEnv(d), { deletePins: d.deletePins }, { sub, kind: "erase" });
        delivered = true;
      } catch {
        fail("purge rooms");
        failed = true;
      }
      if (delivered) await save(phase, "rooms");
    }
    // Check even resumed d1/settle jobs before deleting evidence. A legacy database may
    // predate the write marker. Never treat an inaccessible prefix as an empty one.
    if (d.blob === null) {
      if (!budget.take()) return false;
      if (
        d.storageConflict ||
        (await d.db
          .prepare(`SELECT 1 WHERE ${storageUncertain("?1")}`)
          .bind(d.textOnlyReceipt ?? "")
          .first())
      )
        throw new Error("R2 history");
    }
    if (phase === "r2" && (await sweepR2(d, sub, budget))) await save("d1", cursor);
    if (phase === "d1" && (await sweepD1(d, sub, budget))) await save("settle", cursor);
    // Settle: `putMedia` (R2 first) and a `/changes` that passed the gate before the erase can still
    // land one object / one `accounts` row after the sweeps, so both run once more, late.
    if (
      phase === "settle" &&
      d.now() - job.created_at >= SETTLE_MS &&
      (await sweepD1(d, sub, budget)) &&
      (await sweepR2(d, sub, budget)) &&
      cursor === "rooms"
    ) {
      await save("done", cursor);
      return true;
    }
  } catch (e) {
    if (e instanceof Lost) throw e;
    fail(`purge ${phase}`);
    failed = true;
  }
  // Unfinished: back of the queue. A failure backs off exponentially (bounded) and, repeated, parks
  // (escalation + a slower daily retry); progress or an intentional wait does not count as a failure.
  const now = d.now();
  const attempts = failed ? job.attempts + 1 : 0;
  if (failed && attempts >= PARK_AFTER) escalate(`purge ${phase}`);
  if (!budget.take()) return false; // bookkeeping skipped: the job stays due and runs again next time
  const waitsForSettle = phase === "settle" && cursor === "rooms";
  const nextAt = failed
    ? now + retryDelay(attempts)
    : waitsForSettle
      ? job.created_at + SETTLE_MS
      : 0;
  await d.db
    .prepare(
      `UPDATE lifecycle_jobs SET updated_at = ?1, attempts = ?2, next_at = ?3,
         parked_at = CASE WHEN ?2 >= ${PARK_AFTER} THEN COALESCE(parked_at, ?1) ELSE NULL END
       WHERE id = ?4 AND phase = ?5 AND cursor IS ?6`,
    )
    .bind(now, attempts, nextAt, job.id, phase, cursor)
    .run();
  return false;
}

/** Delivers one revoke to rooms. `true` = done (or absent). Never throws. */
export async function runRevoke(d: JobDeps, sub: string, budget = new Budget()): Promise<boolean> {
  try {
    if (!budget.take()) return false;
    const row = await d.db
      .prepare(
        "SELECT revoked_before, attempts FROM lifecycle_revokes WHERE sub = ? AND done_at IS NULL",
      )
      .bind(sub)
      .first<{ revoked_before: number; attempts: number }>();
    if (!row) return true;
    if (!budget.take()) return false;
    try {
      await removeAccountRooms(
        roomsEnv(d),
        { deletePins: d.deletePins },
        { sub, kind: "revoke", revokedBefore: row.revoked_before },
      );
    } catch {
      fail("revoke rooms");
      const attempts = row.attempts + 1;
      if (attempts >= PARK_AFTER) escalate("revoke rooms");
      const now = d.now();
      if (!budget.take()) return false; // the failure write is a subrequest too; it retries next run
      await d.db
        .prepare(
          `UPDATE lifecycle_revokes SET attempts = ?2, next_at = ?3,
             parked_at = CASE WHEN ?2 >= ${PARK_AFTER} THEN COALESCE(parked_at, ?1) ELSE NULL END
           WHERE sub = ?4 AND revoked_before = ?5 AND done_at IS NULL`,
        )
        .bind(now, attempts, now + retryDelay(attempts), sub, row.revoked_before)
        .run();
      return false;
    }
    // Guarded on the value that was delivered: a newer revoke that arrived meanwhile stays open.
    if (!budget.take()) return false; // delivered but unrecorded: the next run redelivers (idempotent)
    await d.db
      .prepare(
        "UPDATE lifecycle_revokes SET done_at = ?, parked_at = NULL WHERE sub = ? AND revoked_before = ? AND done_at IS NULL",
      )
      .bind(d.now(), sub, row.revoked_before)
      .run();
    return true;
  } catch {
    fail("revoke");
    return false;
  }
}

/** One row per job kind: open count, how many have failed at least once, how many are parked, oldest open `created_at`. */
export const COUNTS_SQL = `SELECT 'purge' AS k, COUNT(*) AS n, COALESCE(SUM(attempts > 0), 0) AS failing,
         COALESCE(SUM(parked_at IS NOT NULL), 0) AS parked, MIN(created_at) AS oldest
         FROM lifecycle_jobs WHERE kind = 'purge' AND phase <> 'done'
       UNION ALL
       SELECT 'revoke', COUNT(*), COALESCE(SUM(attempts > 0), 0),
         COALESCE(SUM(parked_at IS NOT NULL), 0), MIN(created_at)
         FROM lifecycle_revokes WHERE done_at IS NULL`;

/** Operator requeue (tools/lifecycle-ops.ts): every open job is due now and its failure streak restarts. No ids, no subs. */
export const REQUEUE_SQL = [
  "UPDATE lifecycle_jobs SET attempts = 0, next_at = 0, parked_at = NULL WHERE kind = 'purge' AND phase <> 'done'",
  "UPDATE lifecycle_revokes SET attempts = 0, next_at = 0, parked_at = NULL WHERE done_at IS NULL",
];

export interface LifecycleCounts {
  purgePending: number;
  purgeFailing: number;
  purgeParked: number;
  /** Seconds since the oldest unfinished purge job was opened; 0 when none. */
  purgeOldestS: number;
  revokePending: number;
  revokeFailing: number;
  revokeParked: number;
  revokeOldestS: number;
}

/** Counts by state and the oldest age: one read, no subs, no ids. Unfinished work is `pending`, never "erased". */
export async function lifecycleCounts(d: JobDeps): Promise<LifecycleCounts> {
  const { results } = await d.db
    .prepare(COUNTS_SQL)
    .all<{ k: string; n: number; failing: number; parked: number; oldest: number | null }>();
  const row = (k: string) => results.find((r) => r.k === k);
  const age = (r: { oldest: number | null } | undefined): number =>
    r?.oldest === null || r?.oldest === undefined
      ? 0
      : Math.max(0, Math.floor((d.now() - r.oldest) / 1000));
  return {
    purgePending: row("purge")?.n ?? 0,
    purgeFailing: row("purge")?.failing ?? 0,
    purgeParked: row("purge")?.parked ?? 0,
    purgeOldestS: age(row("purge")),
    revokePending: row("revoke")?.n ?? 0,
    revokeFailing: row("revoke")?.failing ?? 0,
    revokeParked: row("revoke")?.parked ?? 0,
    revokeOldestS: age(row("revoke")),
  };
}

/** Cron: resume due jobs (oldest first), log the counts, then prune what retention allows. */
export async function runLifecycleJobs(
  d: JobDeps,
  budget = new Budget(),
  limit = 3,
): Promise<LifecycleCounts | null> {
  const open = async (sql: string): Promise<string[]> => {
    if (!budget.take()) return [];
    return (await d.db.prepare(sql).bind(d.now(), limit).all<{ sub: string }>()).results.map(
      (r) => r.sub,
    );
  };
  for (const sub of await open(
    "SELECT sub FROM lifecycle_jobs WHERE kind = 'purge' AND phase <> 'done' AND next_at <= ? ORDER BY updated_at LIMIT ?",
  ))
    await runPurge(d, sub, budget);
  for (const sub of await open(
    "SELECT sub FROM lifecycle_revokes WHERE done_at IS NULL AND next_at <= ? ORDER BY attempts, created_at LIMIT ?",
  ))
    await runRevoke(d, sub, budget);
  let counts: LifecycleCounts | null = null;
  if (budget.take()) {
    counts = await lifecycleCounts(d);
    if (counts.purgePending + counts.revokePending > 0)
      // oxlint-disable-next-line no-console -- the metric: counts and ages only
      console.log(
        `lifecycle_status purge_pending=${counts.purgePending} purge_failing=${counts.purgeFailing} purge_parked=${counts.purgeParked} purge_oldest_s=${counts.purgeOldestS} revoke_pending=${counts.revokePending} revoke_failing=${counts.revokeFailing} revoke_parked=${counts.revokeParked} revoke_oldest_s=${counts.revokeOldestS}`,
      );
  }
  if (!budget.take()) return counts;
  const now = d.now();
  await d.db.batch([
    d.db.prepare("DELETE FROM lifecycle_inbox WHERE received_at < ?").bind(now - RETAIN_INBOX_MS),
    d.db
      .prepare("DELETE FROM lifecycle_revokes WHERE done_at IS NOT NULL AND done_at < ?")
      .bind(now - RETAIN_INBOX_MS),
    d.db
      .prepare(
        "DELETE FROM lifecycle_jobs WHERE kind = 'purge' AND phase = 'done' AND updated_at < ?",
      )
      .bind(now - RETAIN_DONE_MS),
  ]);
  return counts;
}

/**
 * Has this account's erasure FINISHED? `complete` only when the purge job is done (or there was never
 * anything to clean); a job still open (any phase, any failure, rooms unconfirmed) is `pending`, never
 * reported as erased. `none`: no erasure record at all.
 */
export async function erasureStatus(
  db: D1Like,
  erasure: { lookup(sub: string): Promise<string> },
  sub: string,
): Promise<"none" | "pending" | "complete"> {
  const erased = await db
    .prepare("SELECT 1 AS x FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?))")
    .bind(await erasure.lookup(sub))
    .first();
  if (!erased) return "none";
  const open = await db
    .prepare(
      "SELECT 1 AS x FROM lifecycle_jobs WHERE sub = ? AND kind = 'purge' AND phase <> 'done'",
    )
    .bind(sub)
    .first();
  return open ? "pending" : "complete";
}
