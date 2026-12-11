import { accountPrefix, type BlobStore } from "../blob";
import type { D1Like } from "../d1";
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
  blob: BlobStore;
  /** Service binding `ROOMS`; absent until the second deploy (see docs/LIBRARY-DEPLOY.md). */
  rooms?: RoomsLifecycle;
  deletePins(sub: string): Promise<void>;
  now(): number;
}

/** D1 + R2 operations per run (Workers Free: 50 subrequests per invocation). */
const STEP_BUDGET = 20;
const CHUNK = 1000;
/**
 * `putMedia` writes R2 BEFORE its guarded D1 insert, so an upload in flight when the account was
 * erased can leave one object after the first sweep. The job finishes only after this much time and
 * a final prefix sweep (a request is long over by then).
 */
export const SETTLE_MS = 10 * 60_000;
const CHILD_TABLES = ["media_refs", "revisions", "media", "quizzes", "room_pins"] as const;
const RETAIN_INBOX_MS = 8 * 86_400_000;
const RETAIN_DONE_MS = 30 * 86_400_000;

const fail = (what: string): void =>
  // oxlint-disable-next-line no-console -- a stuck lifecycle job must be visible; never a sub, token or key
  console.error(`lifecycle_job_failed ${what}`);

const roomsEnv = (d: JobDeps): LifecycleDeps => (d.rooms ? { ROOMS: d.rooms } : {});

/** Operations (D1 queries, R2 calls, RPCs) one cron run may spend, shared by every job of that run. */
export class Budget {
  private left: number;
  constructor(n = STEP_BUDGET) {
    this.left = n;
  }
  take(): boolean {
    this.left -= 1;
    return this.left >= 0;
  }
}

/** The CAS of `save` lost: another runner (a restore-replayed reopen) owns the job now. */
class Lost extends Error {}

/** Empties the account's R2 prefix. `true` = confirmed empty; `false` = budget spent, resume later. */
async function sweepR2(d: JobDeps, sub: string, budget: Budget): Promise<boolean> {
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
      "SELECT id, phase, cursor, created_at FROM lifecycle_jobs WHERE sub = ? AND kind = 'purge' AND phase <> 'done'",
    )
    .bind(sub)
    .first<PurgeRow>();
  if (!job) return true;
  let { phase, cursor } = job;
  // Compare-and-set on what this run started from: a purge replayed after a restore reopens the row
  // (phase r2, cursor NULL) and a slower runner must never write its stale progress over it.
  const save = async (next: string, nextCursor: string | null): Promise<void> => {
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
  try {
    // Rooms first and on its own: it is the urgent step, and it must not gate data erasure.
    if (cursor !== "rooms" && budget.take() && budget.take()) {
      let delivered = false;
      try {
        await removeAccountRooms(roomsEnv(d), { deletePins: d.deletePins }, { sub, kind: "erase" });
        delivered = true;
      } catch {
        fail("purge rooms");
      }
      if (delivered) await save(phase, "rooms");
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
  }
  // An unfinished job goes to the back of the queue, so stuck accounts never starve the others.
  await d.db
    .prepare("UPDATE lifecycle_jobs SET updated_at = ? WHERE id = ? AND phase = ? AND cursor IS ?")
    .bind(d.now(), job.id, phase, cursor)
    .run();
  return false;
}

/** Delivers one revoke to rooms. `true` = done (or absent). Never throws. */
export async function runRevoke(d: JobDeps, sub: string, budget = new Budget()): Promise<boolean> {
  try {
    if (!budget.take()) return false;
    const row = await d.db
      .prepare("SELECT revoked_before FROM lifecycle_revokes WHERE sub = ? AND done_at IS NULL")
      .bind(sub)
      .first<{ revoked_before: number }>();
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
      await d.db
        .prepare("UPDATE lifecycle_revokes SET attempts = attempts + 1 WHERE sub = ?")
        .bind(sub)
        .run();
      return false;
    }
    // Guarded on the value that was delivered: a newer revoke that arrived meanwhile stays open.
    await d.db
      .prepare(
        "UPDATE lifecycle_revokes SET done_at = ? WHERE sub = ? AND revoked_before = ? AND done_at IS NULL",
      )
      .bind(d.now(), sub, row.revoked_before)
      .run();
    return true;
  } catch {
    fail("revoke");
    return false;
  }
}

/** Cron: resume open jobs (oldest first), then prune what retention allows. */
export async function runLifecycleJobs(
  d: JobDeps,
  budget = new Budget(),
  limit = 3,
): Promise<void> {
  const open = async (sql: string): Promise<string[]> => {
    if (!budget.take()) return [];
    return (await d.db.prepare(sql).bind(limit).all<{ sub: string }>()).results.map((r) => r.sub);
  };
  for (const sub of await open(
    "SELECT sub FROM lifecycle_jobs WHERE kind = 'purge' AND phase <> 'done' ORDER BY updated_at LIMIT ?",
  ))
    await runPurge(d, sub, budget);
  for (const sub of await open(
    "SELECT sub FROM lifecycle_revokes WHERE done_at IS NULL ORDER BY attempts, created_at LIMIT ?",
  ))
    await runRevoke(d, sub, budget);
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
}
