import { LIMITS } from "./protocol";
import { rowsOf, type Sql, type SqlValue } from "./room-core";
import { LifecycleJobs } from "./lifecycle";
import { ctEqual, newCode, newToken, sha256Hex } from "./util";

/** Single Registry Durable Object core: code routes, display pairing, rate limits, owner index. */

export interface RegistryEnv {
  sql: Sql;
  tx<T>(fn: () => T): T;
  now(): number;
}

export type RouteKind = "viewer" | "privileged" | "display";

interface RouteRow {
  code: string;
  kind: RouteKind;
  room_id: string | null;
  secret_hash: string | null;
  payload_json: string | null;
  expires_at: number;
  revoked_at: number | null;
  device_hash: string | null;
}

/** Delivered once to the display, which confirms before it attaches. */
export interface PairingPayload {
  roomId: string;
  deviceId: string;
  title: string;
  hostLabel: string;
}

export type Gate = { ok: true } | { ok: false; retryAfter: number };

/** Rate-limit keys never store a raw address or account id. */
export function limitKey(value: string): string {
  return sha256Hex(value).slice(0, 16);
}

const OWNER_ROW_TTL_MS = LIMITS.hardMs + 3_600_000;
const CREATE_TTL_MS = 24 * 3_600_000;
/** A claim parked on MEDIA_MISSING that nobody continues (upload failed, tab closed) frees its slot this soon. */
export const MEDIA_WAIT_TTL_MS = 15 * 60_000;
/** Active rooms per account per mode: Board and Arena each keep their own two-room allowance. */
export const MAX_ACTIVE_ROOMS = 2;

export type ClaimResult =
  | { ok: true; roomId: string }
  | { ok: false; code: "CONFLICT" | "ROOM_LIMIT" | "RATE_LIMITED" };

export class RegistryCore {
  private readonly env: RegistryEnv;
  /** Account-removal jobs (O3): own table, own methods (`lifecycle*`). */
  private readonly jobs: LifecycleJobs;

  constructor(env: RegistryEnv) {
    this.env = env;
    this.jobs = new LifecycleJobs(env);
    // The Registry is a singleton (`idFromName`), so creating its tables on first use is fine.
    for (const ddl of [
      `CREATE TABLE IF NOT EXISTS routes(code TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('viewer','privileged','display')),
        room_id TEXT, secret_hash TEXT, payload_json TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER, device_hash TEXT)`,
      "CREATE TABLE IF NOT EXISTS hits(key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)",
      `CREATE TABLE IF NOT EXISTS owners(sub TEXT NOT NULL, room_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(sub, room_id))`,
      `CREATE TABLE IF NOT EXISTS creates(sub TEXT NOT NULL, key TEXT NOT NULL, room_id TEXT NOT NULL,
        token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(sub, key))`,
    ]) {
      env.sql.exec(ddl);
    }
    // Additive columns (re-runs throw "duplicate column": already there). `session_created_at` is the
    // creating session's `createdAt` (N1): the revoke sweep selects on it, not on registration time.
    for (const alter of [
      "ALTER TABLE creates ADD COLUMN media_wait INTEGER",
      "ALTER TABLE creates ADD COLUMN session_created_at INTEGER",
      "ALTER TABLE creates ADD COLUMN arena INTEGER",
      "ALTER TABLE owners ADD COLUMN session_created_at INTEGER",
      "ALTER TABLE owners ADD COLUMN arena INTEGER",
    ]) {
      try {
        env.sql.exec(alter);
      } catch {
        // the column already exists
      }
    }
  }

  private rows<T>(query: string, ...bindings: SqlValue[]): T[] {
    return rowsOf<T>(this.env.sql, query, ...bindings);
  }

  // ---- codes -------------------------------------------------------------------------------

  /** `false` on a (practically impossible) code collision; the caller mints another. */
  register(
    code: string,
    kind: "viewer" | "privileged",
    roomId: string,
    expiresAt: number,
  ): boolean {
    const taken = this.rows<RouteRow>("SELECT * FROM routes WHERE code=?", code)[0];
    if (taken && taken.revoked_at === null && taken.expires_at > this.env.now())
      return code.startsWith("arena:") && taken.room_id === roomId && taken.kind === kind;
    this.env.sql.exec(
      "INSERT OR REPLACE INTO routes VALUES(?,?,?,NULL,NULL,?,NULL,NULL)",
      code,
      kind,
      roomId,
      expiresAt,
    );
    return true;
  }

  revoke(code: string): void {
    this.env.sql.exec(
      "UPDATE routes SET revoked_at=? WHERE code=? AND revoked_at IS NULL",
      this.env.now(),
      code,
    );
  }

  /** Wrong kind, unknown, expired and revoked are indistinguishable: `null` (CODE_INVALID). */
  lookup(code: string, kind: "viewer" | "privileged"): { roomId: string } | null {
    const row = this.rows<RouteRow>("SELECT * FROM routes WHERE code=?", code)[0];
    if (!row || row.kind !== kind || row.room_id === null) return null;
    if (row.revoked_at !== null || row.expires_at <= this.env.now()) return null;
    return { roomId: row.room_id };
  }

  closeRoom(roomId: string): void {
    this.env.tx(() => {
      this.env.sql.exec(
        "UPDATE routes SET revoked_at=? WHERE room_id=? AND revoked_at IS NULL",
        this.env.now(),
        roomId,
      );
      this.env.sql.exec("DELETE FROM owners WHERE room_id=?", roomId);
      this.env.sql.exec("DELETE FROM creates WHERE room_id=?", roomId);
    });
  }

  // ---- flow A: display pairing -------------------------------------------------------------

  createPairing(tokenHash: string): { code: string; secret: string; expiresAt: number } {
    const now = this.env.now();
    const secret = newToken();
    const expiresAt = now + LIMITS.pairingTtlMs;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = newCode(6);
      const taken = this.rows<RouteRow>("SELECT * FROM routes WHERE code=?", code)[0];
      if (taken && taken.revoked_at === null && taken.expires_at > now) continue;
      this.env.sql.exec(
        "INSERT OR REPLACE INTO routes VALUES(?,'display',NULL,?,NULL,?,NULL,?)",
        code,
        sha256Hex(secret),
        expiresAt,
        tokenHash,
      );
      return { code, secret, expiresAt };
    }
    throw new Error("could not allocate a pairing code");
  }

  /**
   * The display's token hash while the pairing exists, is unexpired and unclaimed, else `null`
   * (no side effect). The display keeps the plaintext token; the Registry never sees it.
   */
  pairingHash(code: string): string | null {
    const row = this.rows<RouteRow>("SELECT * FROM routes WHERE code=?", code)[0];
    const claimable =
      row !== undefined &&
      row.kind === "display" &&
      row.revoked_at === null &&
      row.expires_at > this.env.now() &&
      row.payload_json === null;
    return claimable ? row.device_hash : null;
  }

  /** Single use: the first claim wins, a second returns `false`. */
  claimPairing(code: string, payload: PairingPayload): boolean {
    const won = this.rows<{ code: string }>(
      "UPDATE routes SET payload_json=? WHERE code=? AND kind='display' AND payload_json IS NULL AND revoked_at IS NULL AND expires_at>? RETURNING code",
      JSON.stringify(payload),
      code,
      this.env.now(),
    );
    return won.length === 1;
  }

  /** The payload is delivered on one poll only, then wiped and the route revoked. */
  pollPairing(
    code: string,
    secret: string,
  ): { status: "pending" } | { status: "ready"; payload: PairingPayload } | null {
    const row = this.rows<RouteRow>("SELECT * FROM routes WHERE code=?", code)[0];
    if (
      !row ||
      row.kind !== "display" ||
      row.revoked_at !== null ||
      row.expires_at <= this.env.now()
    ) {
      return null;
    }
    if (row.secret_hash === null || !ctEqual(row.secret_hash, sha256Hex(secret))) return null;
    if (row.payload_json === null) return { status: "pending" };
    const payload = JSON.parse(row.payload_json) as PairingPayload;
    this.env.sql.exec(
      "UPDATE routes SET payload_json=NULL, revoked_at=? WHERE code=?",
      this.env.now(),
      code,
    );
    return { status: "ready", payload };
  }

  // ---- rate limits -------------------------------------------------------------------------

  /** Fixed-window counter: counts this hit and reports whether it is over the limit. */
  hit(key: string, limit: number, windowMs: number): Gate {
    const now = this.env.now();
    const row = this.rows<{ window_start: number; count: number }>(
      "SELECT * FROM hits WHERE key=?",
      key,
    )[0];
    if (!row || row.window_start + windowMs <= now) {
      this.env.sql.exec("INSERT OR REPLACE INTO hits VALUES(?,?,1)", key, now);
      return { ok: true };
    }
    if (row.count >= limit) {
      return {
        ok: false,
        retryAfter: Math.max(1, Math.ceil((row.window_start + windowMs - now) / 1000)),
      };
    }
    this.env.sql.exec("UPDATE hits SET count=count+1 WHERE key=?", key);
    return { ok: true };
  }

  /** Read-only: is the key already over its limit? */
  blocked(key: string, limit: number, windowMs: number): Gate {
    const now = this.env.now();
    const row = this.rows<{ window_start: number; count: number }>(
      "SELECT * FROM hits WHERE key=?",
      key,
    )[0];
    if (!row || row.window_start + windowMs <= now || row.count < limit) return { ok: true };
    return {
      ok: false,
      retryAfter: Math.max(1, Math.ceil((row.window_start + windowMs - now) / 1000)),
    };
  }

  /** Redeem: 10/min/IP, and 20 failures/10 min/IP. */
  redeemGate(ip: string): Gate {
    const key = limitKey(ip);
    const failed = this.blocked(`fail:${key}`, 20, 600_000);
    return failed.ok ? this.hit(`redeem:${key}`, 10, 60_000) : failed;
  }

  arenaJoinGate(ip: string): Gate {
    const key = limitKey(ip);
    const failed = this.blocked(`fail:${key}`, 20, 600_000);
    return failed.ok ? this.hit(`arena:${key}`, 60, 60_000) : failed;
  }

  redeemFailed(ip: string): void {
    this.hit(`fail:${limitKey(ip)}`, 20, 600_000);
  }

  createRoomGate(sub: string): Gate {
    return this.hit(`create:${limitKey(sub)}`, 10, 3_600_000);
  }

  /** Owner recovery revokes devices: 5 per hour per account. */
  recoveryGate(sub: string): Gate {
    return this.hit(`recover:${limitKey(sub)}`, 5, 3_600_000);
  }

  /** Same-account second operator: a device credential per call, 20 per hour per account. */
  selfOperatorGate(sub: string): Gate {
    return this.hit(`selfop:${limitKey(sub)}`, 20, 3_600_000);
  }

  pairingGate(ip: string): Gate {
    return this.hit(`pair:${limitKey(ip)}`, 10, 60_000);
  }

  // ---- owner index -------------------------------------------------------------------------

  /**
   * `true` = this room must be swept now: its account is erased, or a revoke voids the creating
   * session (`sessionCreatedAt` <= `revoked_before`), the create racing a sweep that already listed
   * its rooms. The caller sweeps again. Without `sessionCreatedAt` (legacy rows, old callers) the
   * room counts as created by a session of its registration time.
   */
  addOwner(sub: string, roomId: string, sessionCreatedAt?: number, arena = false): boolean {
    const at = Number.isSafeInteger(sessionCreatedAt) ? (sessionCreatedAt as number) : null;
    this.env.sql.exec(
      "INSERT OR REPLACE INTO owners(sub,room_id,created_at,session_created_at,arena) VALUES(?,?,?,?,?)",
      sub,
      roomId,
      this.env.now(),
      at,
      Number(arena),
    );
    this.env.sql.exec("UPDATE creates SET media_wait=NULL WHERE sub=? AND room_id=?", sub, roomId);
    return this.jobs.denied(sub, at ?? this.env.now());
  }

  // ---- account lifecycle (O3) ----------------------------------------------------------------

  lifecycleEnqueue(sub: string, kind: "erase" | "revoke", revokedBefore: number): void {
    this.jobs.enqueue(sub, kind, revokedBefore);
  }
  lifecycleDenied(sub: string, sessionCreatedAt: number): boolean {
    return this.jobs.denied(sub, sessionCreatedAt);
  }
  lifecycleRooms(sub: string): string[] {
    return this.jobs.rooms(sub);
  }
  lifecycleSettle(sub: string, ok: boolean, swept: string[]): void {
    this.jobs.settle(sub, ok, swept);
  }
  lifecycleDue(limit: number): string[] {
    return this.jobs.due(limit);
  }

  /**
   * Create contract. The same key and token hash answers the room the first call allocated (a lost
   * ack is retried safely); the same key with another token is a CONFLICT; a new key needs a free
   * slot. Pending claims count (a room that is not in `owners` yet), so two keys cannot both pass
   * while one waits for a media upload. `roomId` is what the caller will use if the claim is new.
   */
  claimCreate(
    sub: string,
    key: string,
    tokenHash: string,
    roomId: string,
    sessionCreatedAt?: number,
    arena = false,
  ): ClaimResult {
    const now = this.env.now();
    this.env.sql.exec("DELETE FROM creates WHERE created_at<?", now - CREATE_TTL_MS);
    this.expireMediaWaits(now);
    const existing = this.rows<{ room_id: string; token_hash: string }>(
      "SELECT room_id, token_hash FROM creates WHERE sub=? AND key=?",
      sub,
      key,
    )[0];
    if (existing) {
      this.env.sql.exec(
        "UPDATE creates SET media_wait=? WHERE sub=? AND key=? AND media_wait IS NOT NULL",
        now,
        sub,
        key,
      );
      return ctEqual(existing.token_hash, tokenHash)
        ? { ok: true, roomId: existing.room_id }
        : { ok: false, code: "CONFLICT" };
    }
    const active =
      this.rows<{ n: number }>(
        `SELECT (SELECT COUNT(*) FROM owners WHERE sub=?1 AND COALESCE(arena,0)=?2) +
           (SELECT COUNT(*) FROM creates c WHERE c.sub=?1 AND COALESCE(c.arena,0)=?2
              AND NOT EXISTS(SELECT 1 FROM owners o WHERE o.sub=c.sub AND o.room_id=c.room_id)) AS n`,
        sub,
        Number(arena),
      )[0]?.n ?? 0;
    if (active >= MAX_ACTIVE_ROOMS) return { ok: false, code: "ROOM_LIMIT" };
    if (arena && !this.hit("daily-arena", 40, LIMITS.hardMs).ok)
      return { ok: false, code: "RATE_LIMITED" };
    this.env.sql.exec(
      "INSERT INTO creates(sub,key,room_id,token_hash,created_at,session_created_at,arena) VALUES(?,?,?,?,?,?,?)",
      sub,
      key,
      roomId,
      tokenHash,
      now,
      Number.isSafeInteger(sessionCreatedAt) ? (sessionCreatedAt as number) : null,
      Number(arena),
    );
    return { ok: true, roomId };
  }

  /**
   * The create answered MEDIA_MISSING: the claim waits for an upload. Every later `claimCreate` of
   * the key (the retry) refreshes it; unattended, it expires after `MEDIA_WAIT_TTL_MS`.
   */
  markMediaWait(sub: string, key: string): void {
    this.env.sql.exec(
      "UPDATE creates SET media_wait=? WHERE sub=? AND key=?",
      this.env.now(),
      sub,
      key,
    );
  }

  /** Drops abandoned media-waiting claims (never one whose room is already registered). */
  private expireMediaWaits(now: number): void {
    this.env.sql.exec(
      `DELETE FROM creates WHERE media_wait IS NOT NULL AND media_wait<?
         AND NOT EXISTS(SELECT 1 FROM owners o WHERE o.sub=creates.sub AND o.room_id=creates.room_id)`,
      now - MEDIA_WAIT_TTL_MS,
    );
  }

  /** The Room refused the create (definitive error): free the slot for another attempt. */
  releaseCreate(sub: string, key: string): void {
    this.env.sql.exec("DELETE FROM creates WHERE sub=? AND key=?", sub, key);
  }

  owned(sub: string, arena = false): string[] {
    return this.rows<{ room_id: string }>(
      "SELECT room_id FROM owners WHERE sub=? AND COALESCE(arena,0)=? ORDER BY created_at",
      sub,
      Number(arena),
    ).map((r) => r.room_id);
  }

  // ---- housekeeping ------------------------------------------------------------------------

  /** Hourly alarm body. Returns whether any row remains (so the alarm re-arms or stops). */
  prune(): boolean {
    const now = this.env.now();
    this.env.sql.exec("DELETE FROM routes WHERE expires_at<=?", now);
    this.env.sql.exec(
      "DELETE FROM hits WHERE window_start < CASE WHEN key='daily-arena' THEN ? ELSE ? END",
      now - LIMITS.hardMs,
      now - 3_600_000,
    );
    this.env.sql.exec(
      "DELETE FROM owners WHERE created_at < CASE WHEN arena=1 THEN ? ELSE ? END",
      now - 2 * LIMITS.hardMs,
      now - OWNER_ROW_TTL_MS,
    );
    this.env.sql.exec("DELETE FROM creates WHERE created_at<?", now - CREATE_TTL_MS);
    this.expireMediaWaits(now);
    this.jobs.prune();
    return (
      this.rows<{ n: number }>(
        "SELECT (SELECT COUNT(*) FROM routes)+(SELECT COUNT(*) FROM hits)+(SELECT COUNT(*) FROM owners)+(SELECT COUNT(*) FROM creates) AS n",
      )[0]?.n !== 0
    );
  }

  hasRows(): boolean {
    return (
      this.rows<{ n: number }>(
        "SELECT (SELECT COUNT(*) FROM routes)+(SELECT COUNT(*) FROM hits)+(SELECT COUNT(*) FROM owners)+(SELECT COUNT(*) FROM creates) AS n",
      )[0]?.n !== 0
    );
  }
}
