import type { D1Like, D1Stmt } from "../d1";
import type { Erasure } from "../erasure";
import { LIMITS } from "../protocol";

export interface SessionRow {
  id_hash: string;
  sub: string;
  created_at: number;
  last_seen: number;
  idle_exp: number;
  abs_exp: number;
  auth_time: number;
  refresh_enc: string;
  refresh_gen: number;
  refresh_lease_until: number | null;
  at_exp: number;
  revoked_at: number | null;
}

/** Session rows (spec 2.2). Dialect file like store-d1.ts: every statement is keyed by `id_hash` or `sub`. */
export class SessionStore {
  private readonly d1: D1Like;
  private readonly erasure: Erasure;
  constructor(d1: D1Like, erasure: Erasure) {
    this.d1 = d1;
    this.erasure = erasure;
  }

  private stmt(sql: string, ...values: unknown[]): D1Stmt {
    return this.d1.prepare(sql).bind(...values);
  }

  /** Inserts a session; the 20-session cap evicts only the oldest LIVE rows (R9). */
  async create(row: SessionRow): Promise<void> {
    await this.d1.batch([
      this.stmt(
        `DELETE FROM sessions WHERE sub = ? AND revoked_at IS NULL AND id_hash NOT IN (
           SELECT id_hash FROM sessions WHERE sub = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT ?)`,
        row.sub,
        row.sub,
        LIMITS.sessions - 1,
      ),
      this.stmt(
        `INSERT INTO sessions (id_hash, sub, created_at, last_seen, idle_exp, abs_exp, auth_time, refresh_enc,
           refresh_gen, refresh_lease_until, at_exp, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
        row.id_hash,
        row.sub,
        row.created_at,
        row.last_seen,
        row.idle_exp,
        row.abs_exp,
        row.auth_time,
        row.refresh_enc,
        row.refresh_gen,
        row.at_exp,
      ),
    ]);
  }

  get(idHash: string): Promise<SessionRow | null> {
    return this.stmt("SELECT * FROM sessions WHERE id_hash = ?", idHash).first<SessionRow>();
  }

  /** `last_seen` at most once per hour; sliding idle expiry capped by the absolute one. */
  async touch(idHash: string, now: number, idleMs: number): Promise<void> {
    await this.stmt(
      `UPDATE sessions SET last_seen = ?1, idle_exp = CASE WHEN abs_exp < ?1 + ?2 THEN abs_exp ELSE ?1 + ?2 END
       WHERE id_hash = ?3 AND last_seen < ?1 - 3600000`,
      now,
      idleMs,
      idHash,
    ).run();
  }

  /** Single-flight lease: true only for the one request that may present the refresh token (F8). */
  async takeLease(idHash: string, now: number, ms: number): Promise<boolean> {
    const r = await this.stmt(
      `UPDATE sessions SET refresh_lease_until = ?1 + ?2
       WHERE id_hash = ?3 AND revoked_at IS NULL AND (refresh_lease_until IS NULL OR refresh_lease_until < ?1)`,
      now,
      ms,
      idHash,
    ).run();
    return r.meta.changes === 1;
  }

  /** R8: guarded on `refresh_gen` so a stale holder never overwrites a newer rotation. */
  async persistRefresh(
    idHash: string,
    oldGen: number,
    enc: string,
    atExp: number,
  ): Promise<boolean> {
    const r = await this.stmt(
      `UPDATE sessions SET refresh_enc = ?, at_exp = ?, refresh_gen = refresh_gen + 1, refresh_lease_until = NULL
       WHERE id_hash = ? AND refresh_gen = ? AND revoked_at IS NULL`,
      enc,
      atExp,
      idHash,
      oldGen,
    ).run();
    return r.meta.changes === 1;
  }

  async releaseLease(idHash: string): Promise<void> {
    await this.stmt(
      "UPDATE sessions SET refresh_lease_until = NULL WHERE id_hash = ?",
      idHash,
    ).run();
  }

  async revoke(idHash: string, now: number): Promise<void> {
    await this.stmt(
      "UPDATE sessions SET revoked_at = ?, refresh_enc = '' WHERE id_hash = ?",
      now,
      idHash,
    ).run();
  }

  async delete(idHash: string): Promise<void> {
    await this.stmt("DELETE FROM sessions WHERE id_hash = ?", idHash).run();
  }

  /** BCL (R10): only sessions that already existed at the event; a later login survives. */
  async backchannelLogout(sub: string, toeSeconds: number): Promise<number> {
    const r = await this.stmt(
      "DELETE FROM sessions WHERE sub = ? AND created_at <= ?",
      sub,
      (toeSeconds + 60) * 1000,
    ).run();
    return r.meta.changes;
  }

  /** Purge phase A (R9): tombstone, never delete, so the next request can answer 410. */
  async tombstoneSub(sub: string, now: number): Promise<void> {
    await this.stmt(
      "UPDATE sessions SET revoked_at = ?, refresh_enc = '' WHERE sub = ?",
      now,
      sub,
    ).run();
  }

  async deleteExpired(now: number): Promise<void> {
    await this.stmt("DELETE FROM sessions WHERE abs_exp < ?", now).run();
  }

  async queueRevocation(id: string, enc: string, now: number): Promise<void> {
    await this.stmt(
      "INSERT OR IGNORE INTO pending_revocations (id, refresh_enc, attempts, next_at) VALUES (?, ?, 0, ?)",
      id,
      enc,
      now,
    ).run();
  }

  async dueRevocations(
    now: number,
    limit: number,
  ): Promise<{ id: string; refresh_enc: string; attempts: number }[]> {
    return (
      await this.stmt(
        "SELECT id, refresh_enc, attempts FROM pending_revocations WHERE next_at <= ? ORDER BY next_at LIMIT ?",
        now,
        limit,
      ).all<{ id: string; refresh_enc: string; attempts: number }>()
    ).results;
  }

  async revocationDone(id: string): Promise<void> {
    await this.stmt("DELETE FROM pending_revocations WHERE id = ?", id).run();
  }

  /** Backoff 1 min doubling to 6 h; gives up after 20 attempts (the token expires on its own anyway). */
  async revocationFailed(id: string, attempts: number, now: number): Promise<void> {
    if (attempts >= 19) return this.revocationDone(id);
    await this.stmt(
      "UPDATE pending_revocations SET attempts = attempts + 1, next_at = ? WHERE id = ?",
      now + Math.min(60_000 * 2 ** attempts, 21_600_000),
      id,
    ).run();
  }

  async isErased(sub: string): Promise<boolean> {
    return (
      (await this.stmt(
        "SELECT 1 AS x FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?))",
        await this.erasure.lookup(sub),
      ).first()) !== null
    );
  }
}
