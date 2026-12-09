import { LIMITS } from "./protocol";
import { rowsOf, type Sql, type SqlValue } from "./room-core";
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

export class RegistryCore {
  private readonly env: RegistryEnv;

  constructor(env: RegistryEnv) {
    this.env = env;
    // The Registry is a singleton (`idFromName`), so creating its tables on first use is fine.
    for (const ddl of [
      `CREATE TABLE IF NOT EXISTS routes(code TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('viewer','privileged','display')),
        room_id TEXT, secret_hash TEXT, payload_json TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER, device_hash TEXT)`,
      "CREATE TABLE IF NOT EXISTS hits(key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)",
      `CREATE TABLE IF NOT EXISTS owners(sub TEXT NOT NULL, room_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(sub, room_id))`,
    ]) {
      env.sql.exec(ddl);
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
    if (taken && taken.revoked_at === null && taken.expires_at > this.env.now()) return false;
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

  addOwner(sub: string, roomId: string): void {
    this.env.sql.exec("INSERT OR REPLACE INTO owners VALUES(?,?,?)", sub, roomId, this.env.now());
  }

  owned(sub: string): string[] {
    return this.rows<{ room_id: string }>(
      "SELECT room_id FROM owners WHERE sub=? ORDER BY created_at",
      sub,
    ).map((r) => r.room_id);
  }

  // ---- housekeeping ------------------------------------------------------------------------

  /** Hourly alarm body. Returns whether any row remains (so the alarm re-arms or stops). */
  prune(): boolean {
    const now = this.env.now();
    this.env.sql.exec("DELETE FROM routes WHERE expires_at<=?", now);
    this.env.sql.exec("DELETE FROM hits WHERE window_start<?", now - 3_600_000);
    this.env.sql.exec("DELETE FROM owners WHERE created_at<?", now - OWNER_ROW_TTL_MS);
    return (
      this.rows<{ n: number }>(
        "SELECT (SELECT COUNT(*) FROM routes)+(SELECT COUNT(*) FROM hits)+(SELECT COUNT(*) FROM owners) AS n",
      )[0]?.n !== 0
    );
  }

  hasRows(): boolean {
    return (
      this.rows<{ n: number }>(
        "SELECT (SELECT COUNT(*) FROM routes)+(SELECT COUNT(*) FROM hits)+(SELECT COUNT(*) FROM owners) AS n",
      )[0]?.n !== 0
    );
  }
}
