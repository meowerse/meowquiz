import { rowsOf, type Sql } from "./room-core";

/**
 * Rooms lifecycle policy (owner decisions O2 and O3, roadmap Addendum 7). Pure: no I/O, so the
 * Room Durable Object, the Registry and the tests share one definition.
 */

/**
 * O2: while the verification service (library/Auth) is unreachable, a previously authorized
 * privileged device continues for at most this long, measured from its LAST SUCCESSFUL `check`.
 * A failed check never renews it. After it, privileged commands pause (retryable) until a check
 * succeeds again.
 */
export const AUTH_OUTAGE_GRACE_MS = 5 * 60_000;
/** A `checked_at` this far in the future is not trusted (clock went backwards): no grace. */
const CLOCK_SKEW_MS = 60_000;

export function withinOutageGrace(checkedAt: number, now: number): boolean {
  if (checkedAt - now > CLOCK_SKEW_MS) return false;
  return now - checkedAt <= AUTH_OUTAGE_GRACE_MS;
}

/** `erase`: account deleted. `revoke`: account revoked (sessions created at or before `revokedBefore` are void). */
export type LifecycleKind = "erase" | "revoke";

/** `revoke` tombstones outlive any session (the absolute session lifetime is far shorter). */
const REVOKE_TOMBSTONE_MS = 90 * 24 * 3_600_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 3_600_000;

export const LIFECYCLE_DDL = `CREATE TABLE IF NOT EXISTS lifecycle(
  sub TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('erase','revoke')), revoked_before INTEGER NOT NULL,
  created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, done_at INTEGER)`;

interface Job {
  sub: string;
  kind: LifecycleKind;
  revoked_before: number;
  attempts: number;
  done_at: number | null;
}

interface JobEnv {
  sql: Sql;
  tx<T>(fn: () => T): T;
  now(): number;
}

/**
 * Durable account-removal jobs, one row per account, kept in the Registry Durable Object (it
 * already maps `sub -> rooms`). The row is written BEFORE any room is touched and is only marked
 * done when every room of the account is gone, so a crash or a failed room retries (`due`).
 */
export class LifecycleJobs {
  private readonly env: JobEnv;

  constructor(env: JobEnv) {
    this.env = env;
    env.sql.exec(LIFECYCLE_DDL);
  }

  private job(sub: string): Job | undefined {
    return rowsOf<Job>(this.env.sql, "SELECT * FROM lifecycle WHERE sub=?", sub)[0];
  }

  /** Idempotent. `erase` is sticky; `revoked_before` only grows; a changed row reopens a done job. */
  enqueue(sub: string, kind: LifecycleKind, revokedBefore: number): void {
    const now = this.env.now();
    this.env.tx(() => {
      const old = this.job(sub);
      if (!old) {
        this.env.sql.exec(
          "INSERT INTO lifecycle(sub,kind,revoked_before,created_at,next_at) VALUES(?,?,?,?,?)",
          sub,
          kind,
          revokedBefore,
          now,
          now,
        );
        return;
      }
      const nextKind = old.kind === "erase" || kind === "erase" ? "erase" : "revoke";
      const nextBefore = Math.max(old.revoked_before, revokedBefore);
      if (nextKind === old.kind && nextBefore === old.revoked_before) return;
      this.env.sql.exec(
        "UPDATE lifecycle SET kind=?, revoked_before=?, done_at=NULL, attempts=0, next_at=? WHERE sub=?",
        nextKind,
        nextBefore,
        now,
        sub,
      );
    });
  }

  /** R11: an erased account, or a session created at or before `revoked_before`, is refused. */
  denied(sub: string, sessionCreatedAt: number): boolean {
    const job = this.job(sub);
    return job !== undefined && (job.kind === "erase" || sessionCreatedAt <= job.revoked_before);
  }

  /**
   * Must a room created now be swept at once? Only for an erased account: a `revoke` voids sessions
   * created at or before `revoked_before`, and a room created after it belongs to a newer session.
   */
  open(sub: string): boolean {
    return this.job(sub)?.kind === "erase";
  }

  /**
   * The room-creation cutoff of a sweep: `erase` takes every room, `revoke` only rooms registered
   * at or before `revoked_before` (so `revoked_before = 0` erases nothing). A room an OLD session
   * created after the cutoff is not swept here; its devices end through the per-device session check.
   */
  private cutoff(sub: string): number {
    const job = this.job(sub);
    return job?.kind === "revoke" ? job.revoked_before : Number.MAX_SAFE_INTEGER;
  }

  /** Owned rooms plus rooms whose create is still pending (claimed, not yet registered), within the cutoff. */
  rooms(sub: string): string[] {
    return rowsOf<{ room_id: string }>(
      this.env.sql,
      `SELECT room_id FROM owners WHERE sub=?1 AND created_at<=?2
       UNION SELECT room_id FROM creates WHERE sub=?1 AND created_at<=?2`,
      sub,
      this.cutoff(sub),
    ).map((r) => r.room_id);
  }

  /** Every swept room is gone (`ok`): drop exactly those routes and finish. Otherwise back off and retry. */
  settle(sub: string, ok: boolean, swept: string[] = []): void {
    const now = this.env.now();
    if (ok) {
      this.env.tx(() => {
        // Only the ids this sweep listed: a room registered while it ran keeps its route (addOwner answered `true`).
        for (const id of swept) {
          this.env.sql.exec("DELETE FROM owners WHERE sub=? AND room_id=?", sub, id);
          this.env.sql.exec("DELETE FROM creates WHERE sub=? AND room_id=?", sub, id);
        }
        this.env.sql.exec("UPDATE lifecycle SET done_at=? WHERE sub=?", now, sub);
      });
      return;
    }
    const attempts = (this.job(sub)?.attempts ?? 0) + 1;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts, 7));
    this.env.sql.exec(
      "UPDATE lifecycle SET attempts=?, next_at=? WHERE sub=?",
      attempts,
      now + delay,
      sub,
    );
  }

  /** Accounts whose sweep is open and whose backoff has passed. */
  due(limit: number): string[] {
    return rowsOf<{ sub: string }>(
      this.env.sql,
      "SELECT sub FROM lifecycle WHERE done_at IS NULL AND next_at<=? ORDER BY next_at LIMIT ?",
      this.env.now(),
      limit,
    ).map((r) => r.sub);
  }

  /** `erase` rows stay forever (one tiny row per erased account: the permanent R11 tombstone). */
  prune(): void {
    this.env.sql.exec(
      "DELETE FROM lifecycle WHERE kind='revoke' AND done_at IS NOT NULL AND done_at<?",
      this.env.now() - REVOKE_TOMBSTONE_MS,
    );
  }
}
