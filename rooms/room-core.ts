import { toAudienceQuiz, type VerdictInfo } from "../src/contracts/session";
import {
  applyCommand,
  DEFAULT_APPEARANCE,
  type Appearance,
  type RoomGame,
} from "../src/core/commands";
import { quizAppearance } from "../src/core/appearance";
import { MEDIA_NAME, publicRefs, quizRefs, refsValid } from "./media";
import { SERVER_NEW_CONTENT } from "../src/contracts/quiz";
import { distributionHeld, parseQuiz, serializeQuizText, validateQuiz } from "../src/core/quiz";
import { GameSession, questionKey } from "../src/core/session";
import { createSessionView } from "../src/sync/protocol";
import {
  CLOSE,
  LIMITS,
  clientFrameSchema,
  createRoomSchema,
  privFrameSchema,
  quizWireSchema,
  viewerFrameSchema,
  type AdminAction,
  type ClientFrame,
  FEATURES,
  type ErrorCode,
  type Priv,
  type PrivFrame,
  type PublicView,
  type Role,
  type ViewerFrame,
} from "./protocol";
import { ctEqual, newCode, newId, newToken, sha256Hex } from "./util";

// ---------------------------------------------------------------------------------------------
// Storage seam: `SqlStorage` in a Durable Object, `bun:sqlite` in tests (see test-sql.ts).

export type SqlValue = string | number | null;
export interface SqlCursor<T> {
  toArray(): T[];
}
export interface Sql {
  exec(query: string, ...bindings: SqlValue[]): SqlCursor<Record<string, unknown>>;
}

/** Typed read over the untyped seam (`SqlStorage` rows are `Record<string, SqlStorageValue>`). */
export function rowsOf<T>(sql: Sql, query: string, ...bindings: SqlValue[]): T[] {
  return sql.exec(query, ...bindings).toArray() as T[];
}

/** Socket-side facts the core cannot know. The lease lives here, never in a table. */
export interface Presence {
  /** Renews the lease of an open socket of `deviceId` (attachment write, no row write). */
  touch(deviceId: string, now: number): void;
  /** Newest `lastSeen` over the device's open sockets, `null` when it has none. */
  lastSeen(deviceId: string): number | null;
  connected(deviceId: string): boolean;
}

export interface RoomEnv {
  sql: Sql;
  /** `ctx.storage.transactionSync` in the DO. */
  tx<T>(fn: () => T): T;
  now(): number;
  presence: Presence;
  /** Test seam; production leaves it unset, so SERVER_NEW_CONTENT decides. */
  newContent?: boolean;
}

export type RegistryOp =
  | { op: "register"; code: string; kind: "viewer" | "privileged"; expiresAt: number }
  | { op: "revoke"; code: string }
  | { op: "closeRoom" };

/** What the socket layer must do after a frame. The core never touches a socket. */
export interface Outcome {
  /** Frames for the sender only. */
  reply: string[];
  /** `game`: `state` to everybody (per role). `priv`: `state` to privileged sockets only. */
  broadcast?: "game" | "priv";
  /** Send an `operator` frame to privileged sockets. */
  operator?: true;
  close?: { code: number; reason: string };
  kick?: { deviceId: string; code: number }[];
  /** Room closed or expired: `closed` frame to all, then close 4002. */
  closeAll?: true;
  registry?: RegistryOp[];
  alarmAt?: number;
  /** Set on a mint: the DO rolls it back with `failMint` if the Registry write fails. */
  mint?: { code: string; id: string };
}

/** Outbound validation failed: never send, close 1011 and log the code only. */
export class OutboundError extends Error {}

type Fail = { ok: false; code: ErrorCode };
type Ok<T> = { ok: true } & T;
export type Result<T> = Ok<T> | Fail;
const fail = (code: ErrorCode): Fail => ({ ok: false, code });

interface RoomRow {
  status: "active" | "closed";
  owner_sub: string;
  quiz_json: string;
  quiz_rev: string;
  public_rev: string;
  created_at: number;
  closed_at: number | null;
  /** Bumped by owner recovery: every privileged device of an older generation is invalid. */
  priv_gen: number;
}
interface GameRow {
  revision: number;
  epoch: number;
  active_device: string | null;
  session_json: string;
  verdict_json: string | null;
  appearance_json: string;
  last_cmd_at: number;
}
interface DeviceRow {
  device_id: string;
  role: Role;
  sub: string | null;
  label: string;
  token_hash: string;
  created_at: number;
  revoked_at: number | null;
  /** The session this privileged device is bound to (null for viewers). */
  sref: string | null;
  gen: number;
  checked_at: number;
}
interface CodeRow {
  code: string;
  kind: "viewer" | "privileged";
  expires_at: number;
  uses: number;
  max_uses: number;
  revoked_at: number | null;
}

const DDL = [
  `CREATE TABLE room(id INTEGER PRIMARY KEY CHECK(id=1), status TEXT NOT NULL CHECK(status IN('active','closed')),
    owner_sub TEXT NOT NULL, quiz_json TEXT NOT NULL, quiz_rev TEXT NOT NULL, public_rev TEXT NOT NULL,
    created_at INTEGER NOT NULL, closed_at INTEGER, priv_gen INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE game(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, epoch INTEGER NOT NULL,
    active_device TEXT, session_json TEXT NOT NULL, verdict_json TEXT, appearance_json TEXT NOT NULL,
    last_cmd_at INTEGER NOT NULL)`,
  `CREATE TABLE devices(device_id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN('owner','operator','co_host','viewer')),
    sub TEXT, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER,
    sref TEXT, gen INTEGER NOT NULL DEFAULT 1, checked_at INTEGER NOT NULL DEFAULT 0,
    CHECK((role='viewer' AND sub IS NULL) OR (role!='viewer' AND sub IS NOT NULL)),
    CHECK((role='viewer') = (sref IS NULL)))`,
  `CREATE TABLE codes(code TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('viewer','privileged')),
    expires_at INTEGER NOT NULL, uses INTEGER NOT NULL, max_uses INTEGER NOT NULL, revoked_at INTEGER)`,
  `CREATE TABLE commands(device_id TEXT NOT NULL, command_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
    revision INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(device_id, command_id))`,
];

function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canon(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** A room created without an appearance takes the quiz's own colours; media never reaches a room. */
function quizRoomAppearance(quiz: Parameters<typeof quizAppearance>[0]): Appearance {
  const look = quizAppearance(quiz);
  if (!look) return DEFAULT_APPEARANCE;
  const { background: _media, ...colours } = look;
  return { ...DEFAULT_APPEARANCE, ...colours };
}

export class RoomCore {
  private quizCache: { rev: string; wire: ReturnType<typeof quizWireSchema.parse> } | null = null;

  private readonly env: RoomEnv;

  constructor(env: RoomEnv) {
    this.env = env;
  }

  /** DDL runs only in `create`; every other entry point checks this first (no write). */
  static exists(sql: Sql): boolean {
    return (
      rowsOf<{ n: number }>(
        sql,
        "SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='room'",
      ).length > 0
    );
  }

  private get sql(): Sql {
    return this.env.sql;
  }

  private one<T>(query: string, ...bindings: SqlValue[]): T | undefined {
    return rowsOf<T>(this.sql, query, ...bindings)[0];
  }

  private room(): RoomRow {
    const row = this.one<RoomRow>("SELECT * FROM room WHERE id=1");
    if (!row) throw new Error("room row missing");
    return row;
  }

  private gameRow(): GameRow {
    const row = this.one<GameRow>("SELECT * FROM game WHERE id=1");
    if (!row) throw new Error("game row missing");
    return row;
  }

  private device(deviceId: string): DeviceRow | undefined {
    return this.one<DeviceRow>("SELECT * FROM devices WHERE device_id=?", deviceId);
  }

  /** The parsed quiz wire is cached by `quiz_rev` and rebuilt after a wake. */
  private quizWire(room: RoomRow): ReturnType<typeof quizWireSchema.parse> {
    if (this.quizCache?.rev !== room.quiz_rev) {
      this.quizCache = {
        rev: room.quiz_rev,
        wire: quizWireSchema.parse(JSON.parse(room.quiz_json)),
      };
    }
    return this.quizCache.wire;
  }

  private loadGame(room: RoomRow, row: GameRow): RoomGame {
    const stored: unknown = JSON.parse(row.session_json);
    const session = GameSession.fromState({
      ...(stored as Record<string, unknown>),
      quiz: this.quizWire(room),
    });
    if (!session) throw new Error("session could not be rebuilt");
    // Autostart is lazy: a finished read-delay becomes a running countdown from the absolute
    // timestamps (startsAt + remaining), on the SERVER clock. No alarm or timer is needed, and
    // every projection and command sees the same settled state.
    session.tickTimer(this.env.now());
    return {
      session,
      // Rows written before the auto-return fields existed carry no countdown.
      verdict: row.verdict_json
        ? ({ returnAt: null, returnMs: 0, ...JSON.parse(row.verdict_json) } as VerdictInfo)
        : null,
      appearance: JSON.parse(row.appearance_json) as Appearance,
    };
  }

  private sessionJson(game: RoomGame, now: number): string {
    const { quiz: _quiz, ...rest } = game.session.toState(now);
    return JSON.stringify(rest);
  }

  // -------------------------------------------------------------------------------------------
  // Creation.

  /**
   * `token` is the owner device token chosen by the client (create contract): the same token on a
   * retry returns the existing room's owner device and does not re-seed (`replay`). Without it the
   * core mints one (room-core tests). `sref` defaults to a value no real session can have, so a
   * caller that forgets it makes the device unusable (fail closed), never unbound.
   */
  createRoom(
    body: string,
    sub: string,
    sref = `unbound:${sub}`,
    token: string = newToken(),
  ): Result<{ deviceId: string; token: string; alarmAt: number; replay?: true }> {
    if (byteLength(body) > LIMITS.uploadBytes) return fail("TOO_LARGE");
    if (RoomCore.exists(this.sql)) {
      const owner = this.one<DeviceRow>(
        "SELECT * FROM devices WHERE token_hash=? AND role='owner' AND revoked_at IS NULL",
        sha256Hex(token),
      );
      return owner && this.room().owner_sub === sub
        ? { ok: true, deviceId: owner.device_id, token, alarmAt: 0, replay: true }
        : fail("INTERNAL");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return fail("BAD_MESSAGE");
    }
    const parsed = createRoomSchema.safeParse(raw);
    if (!parsed.success) return fail("BAD_MESSAGE");
    const wire = quizWireSchema.safeParse(parsed.data.quiz);
    if (!wire.success) return fail("QUIZ_INVALID");
    const quiz = parseQuiz(wire.data, "room");
    quiz.id = "room";
    if (validateQuiz(quiz).length > 0) return fail("QUIZ_INVALID");
    // Distribution hold (Addendum 8), enforced here as well as in the client: a held quiz never becomes a room.
    if (distributionHeld(quiz, this.env.newContent ?? SERVER_NEW_CONTENT))
      return fail("QUIZ_INVALID");
    // Images are the owner's library media: a ref that is not a library name can never be served.
    if (!refsValid(quizRefs(quiz))) return fail("QUIZ_INVALID");

    const now = this.env.now();
    const appearance = parsed.data.appearance ?? quizRoomAppearance(quiz);
    let session = GameSession.create(quiz, parsed.data.teams, newId());
    const seed = parsed.data.seed;
    if (seed) {
      if (seed.scores.length !== session.teams.length) return fail("BAD_MESSAGE");
      if (seed.archived && seed.archived.length !== session.teams.length) {
        return fail("BAD_MESSAGE");
      }
      if (seed.colorIndexes && seed.colorIndexes.length !== session.teams.length) {
        return fail("BAD_MESSAGE");
      }
      if (
        seed.teamIds &&
        (seed.teamIds.length !== session.teams.length ||
          new Set(seed.teamIds).size !== seed.teamIds.length)
      ) {
        return fail("BAD_MESSAGE");
      }
      // Canonical, unique `t:q` keys only: anything else would be silently dropped by fromState.
      const canonical = seed.answered.every((key) => {
        const [t, q] = key.split(":").map(Number);
        return t !== undefined && q !== undefined && key === questionKey(t, q);
      });
      if (!canonical || new Set(seed.answered).size !== seed.answered.length) {
        return fail("BAD_MESSAGE");
      }
      const state = session.toState(now);
      const seededTeams = state.teams.map((team, index) => ({
        id: seed.teamIds?.[index] ?? team.id,
        name: team.name,
        score: seed.scores[index] ?? 0,
        colorIndex: seed.colorIndexes?.[index] ?? team.colorIndex,
        ...(seed.archived?.[index] === true ? { archived: true } : {}),
      }));
      if (!seededTeams.some((team) => !team.archived)) return fail("BAD_MESSAGE");
      let requestedTeamId: string | undefined;
      if (seed.currentTeamId !== undefined) {
        const target = seededTeams.find((team) => team.id === seed.currentTeamId);
        if (!target || target.archived) return fail("BAD_MESSAGE");
        requestedTeamId = target.id;
      } else if (seed.currentTeamIndex !== undefined) {
        const target = seededTeams[seed.currentTeamIndex];
        if (!target || target.archived) return fail("BAD_MESSAGE");
        requestedTeamId = target.id;
      } else {
        requestedTeamId = seededTeams.find((team) => !team.archived)?.id;
      }
      const seeded = GameSession.fromState({
        ...state,
        teams: seededTeams,
        answered: seed.answered,
        currentTeamId: requestedTeamId ?? state.currentTeamId,
        ...(seed.answerHistory ? { answerHistory: seed.answerHistory } : {}),
        open: seed.open,
        reveal: seed.reveal,
        pickedOption: seed.pickedOption,
        ...(seed.pickedOptions !== undefined ? { pickedOptions: seed.pickedOptions } : {}),
      });
      if (!seeded || seeded.toState(now).answered.length !== seed.answered.length) {
        return fail("BAD_MESSAGE");
      }
      session = seeded;
    }
    const quizText = serializeQuizText(quiz);
    const deviceId = newId();
    const alarmAt = now + LIMITS.idleMs;
    const { quiz: _quiz, ...state } = session.toState(now);
    this.env.tx(() => {
      for (const statement of DDL) this.sql.exec(statement);
      this.sql.exec(
        "INSERT INTO room(id,status,owner_sub,quiz_json,quiz_rev,public_rev,created_at) VALUES(1,'active',?,?,?,?,?)",
        sub,
        quizText,
        sha256Hex(quizText),
        sha256Hex(canon(toAudienceQuiz(quiz))),
        now,
      );
      this.sql.exec(
        "INSERT INTO game VALUES(1,0,1,?,?,NULL,?,?)",
        deviceId,
        JSON.stringify(state),
        JSON.stringify(appearance),
        now,
      );
      this.insertDevice(deviceId, "owner", sub, "", sha256Hex(token), now, sref, 1);
    });
    return { ok: true, deviceId, token, alarmAt };
  }

  /** Arena shares the device/session and recovery tables, never the Board projection. */
  initArena(sub: string, sref: string, token: string, quiz: string, now: number) {
    for (const statement of DDL) this.sql.exec(statement);
    const deviceId = newId();
    this.sql.exec(
      "INSERT INTO room(id,status,owner_sub,quiz_json,quiz_rev,public_rev,created_at) VALUES(1,'active',?,?,?,'',?)",
      sub,
      quiz,
      sha256Hex(quiz),
      now,
    );
    this.sql.exec("INSERT INTO game VALUES(1,0,1,NULL,'',NULL,'',?)", now);
    this.insertDevice(deviceId, "owner", sub, "", sha256Hex(token), now, sref);
    return deviceId;
  }

  arenaViewer() {
    return this.count("viewer") >= LIMITS.viewers ? null : this.newDevice("viewer", null);
  }

  private insertDevice(
    deviceId: string,
    role: Role,
    sub: string | null,
    label: string,
    tokenHash: string,
    now: number,
    sref: string | null = null,
    gen = 1,
  ): void {
    // A privileged device is bound to the session that minted it and to the current generation.
    this.sql.exec(
      "INSERT INTO devices(device_id,role,sub,label,token_hash,created_at,sref,gen,checked_at) VALUES(?,?,?,?,?,?,?,?,?)",
      deviceId,
      role,
      sub,
      label,
      tokenHash,
      now,
      sref,
      gen,
      sref === null ? 0 : now,
    );
  }

  private count(role: "viewer" | "privileged"): number {
    const where = role === "viewer" ? "role='viewer'" : "role!='viewer'";
    return (
      this.one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM devices WHERE ${where} AND revoked_at IS NULL`,
      )?.n ?? 0
    );
  }

  /** `tokenHash` is supplied only by pairing, where the display keeps the plaintext token. */
  private newDevice(
    role: Role,
    sub: string | null,
    tokenHash?: string,
    sref: string | null = null,
  ): { deviceId: string; token: string } {
    const deviceId = newId();
    const token = tokenHash === undefined ? newToken() : "";
    const now = this.env.now();
    // Labels are chosen by the owner; an empty one is rendered by each client in its own
    // language. Server state never holds translated text.
    this.insertDevice(
      deviceId,
      role,
      sub,
      "",
      tokenHash ?? sha256Hex(token),
      now,
      sref,
      sref === null ? 1 : this.room().priv_gen,
    );
    return { deviceId, token };
  }

  // -------------------------------------------------------------------------------------------
  // Credentials: redeem, recover, pair.

  /** Resolves a device token. Revoked or unknown -> `null` (the caller closes 4001 / 401). */
  authenticate(token: string): { deviceId: string; role: Role } | null {
    if (!RoomCore.exists(this.sql)) return null;
    const row = this.one<DeviceRow>(
      "SELECT * FROM devices WHERE token_hash=? AND revoked_at IS NULL",
      sha256Hex(token),
    );
    return row && !this.stale(row) ? { deviceId: row.device_id, role: row.role } : null;
  }

  /** A privileged device of an older generation (before an owner recovery) is never valid again. */
  private stale(row: DeviceRow): boolean {
    return row.role !== "viewer" && row.gen !== this.room().priv_gen;
  }

  /** True while the device exists and is not revoked. */
  isActive(deviceId: string): boolean {
    const row = this.device(deviceId);
    return row !== undefined && row.revoked_at === null;
  }

  /** What the socket layer needs to bind a privileged device to a live session; `null` for viewers. */
  bound(deviceId: string): { sub: string; sref: string; checkedAt: number } | null {
    const row = this.device(deviceId);
    return row && row.role !== "viewer" && row.sref !== null && row.sub !== null
      ? { sub: row.sub, sref: row.sref, checkedAt: row.checked_at }
      : null;
  }

  /**
   * Rebind (every login issues a new session id): a privileged device that presents a live
   * principal of the SAME account, its generation current and not revoked, moves to the new
   * session. An `owner` device also needs the Auth login to be recent (`maxAgeSeconds`); an
   * operator or co-host does not. A stale generation never rebinds. Returns whether the device
   * is bound to `principal.sref` afterwards.
   */
  rebind(
    deviceId: string,
    principal: { sub: string; sref: string; authTime: number },
    nowSeconds: number,
    maxAgeSeconds: number,
  ): boolean {
    const row = this.device(deviceId);
    if (!row || row.role === "viewer" || row.revoked_at !== null || this.stale(row)) return false;
    if (row.sub !== principal.sub) return false;
    if (row.sref === principal.sref) return true;
    if (row.role === "owner" && nowSeconds - principal.authTime > maxAgeSeconds) return false;
    this.sql.exec(
      "UPDATE devices SET sref=?, checked_at=? WHERE device_id=?",
      principal.sref,
      this.env.now(),
      deviceId,
    );
    return true;
  }

  /** The session of these devices was just proven alive. */
  markChecked(srefs: string[]): void {
    for (const sref of srefs) {
      this.sql.exec("UPDATE devices SET checked_at=? WHERE sref=?", this.env.now(), sref);
    }
  }

  /** A device whose account was erased: revoked like any other. */
  revokeDevice(deviceId: string): void {
    this.sql.exec(
      "UPDATE devices SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL",
      this.env.now(),
      deviceId,
    );
  }

  /** The nack for a command the socket layer refused before the core saw it. */
  refuse(id: string, code: ErrorCode): string {
    return this.nack(id, code);
  }

  private takeCode(code: string, kind: "viewer" | "privileged"): CodeRow | null {
    const row = this.one<CodeRow>("SELECT * FROM codes WHERE code=?", code);
    // Wrong kind, expired, revoked and used-up all look identical: no oracle.
    if (!row || !ctEqual(row.code, code) || row.kind !== kind) return null;
    if (row.revoked_at !== null || row.expires_at <= this.env.now() || row.uses >= row.max_uses) {
      return null;
    }
    return row;
  }

  redeemViewer(
    code: string,
  ): Result<{ deviceId: string; token: string; title: string; hostLabel: string }> {
    if (!RoomCore.exists(this.sql)) return fail("ROOM_CLOSED");
    if (this.room().status !== "active") return fail("ROOM_CLOSED");
    if (!this.takeCode(code, "viewer")) return fail("CODE_INVALID");
    if (this.count("viewer") >= LIMITS.viewers) return fail("ROOM_FULL");
    const device = this.env.tx(() => {
      this.sql.exec("UPDATE codes SET uses=uses+1 WHERE code=?", code);
      return this.newDevice("viewer", null);
    });
    return { ok: true, ...device, ...this.identity() };
  }

  redeemPrivileged(
    code: string,
    sub: string,
    sref = `unbound:${sub}`,
  ): Result<{ deviceId: string; token: string }> {
    if (!RoomCore.exists(this.sql)) return fail("ROOM_CLOSED");
    if (this.room().status !== "active") return fail("ROOM_CLOSED");
    if (!this.takeCode(code, "privileged")) return fail("CODE_INVALID");
    if (this.count("privileged") >= LIMITS.privileged) return fail("ROOM_FULL");
    const device = this.env.tx(() => {
      this.sql.exec("UPDATE codes SET uses=uses+1 WHERE code=?", code);
      return this.newDevice("co_host", sub, undefined, sref);
    });
    return { ok: true, ...device };
  }

  /**
   * Owner recovery: the same `sub` as the creator gets a new owner device and EVERY other owner,
   * self-minted operator and code-joined co-host device is revoked, together with every unused
   * invite code, in one transaction (a thief holding the old owner device must keep no power:
   * not a co-host seat it already redeemed, nor an invite code it minted and is holding).
   * Legitimate co-hosts redeem a fresh code. That also frees every slot, so the privileged cap
   * cannot lock the owner out. If a revoked device was the active operator the seat becomes empty
   * (epoch + 1) and the new device takes it. Exactly one live privileged device exists afterwards.
   */
  createOwnerDevice(
    sub: string,
    sref = `unbound:${sub}`,
  ): Result<{
    deviceId: string;
    token: string;
    revoked: string[];
    revokedCodes: string[];
    operatorChanged: boolean;
  }> {
    if (!RoomCore.exists(this.sql)) return fail("ROOM_CLOSED");
    const room = this.room();
    if (room.status !== "active") return fail("ROOM_CLOSED");
    if (!ctEqual(sha256Hex(room.owner_sub), sha256Hex(sub))) return fail("FORBIDDEN");
    const revoked = rowsOf<{ device_id: string }>(
      this.sql,
      "SELECT device_id FROM devices WHERE role!='viewer' AND revoked_at IS NULL",
    ).map((d) => d.device_id);
    const revokedCodes = rowsOf<{ code: string }>(
      this.sql,
      "SELECT code FROM codes WHERE kind='privileged' AND revoked_at IS NULL",
    ).map((c) => c.code);
    const now = this.env.now();
    const active = this.gameRow().active_device;
    const wasActive = active !== null && revoked.includes(active);
    const device = this.env.tx(() => {
      // The generation bump invalidates every older privileged device by predicate; the rows are
      // also marked revoked so the privileged cap and the device list stay accurate.
      this.sql.exec("UPDATE room SET priv_gen=priv_gen+1 WHERE id=1");
      this.sql.exec(
        "UPDATE devices SET revoked_at=? WHERE role!='viewer' AND revoked_at IS NULL",
        now,
      );
      this.sql.exec(
        "UPDATE codes SET revoked_at=? WHERE kind='privileged' AND revoked_at IS NULL",
        now,
      );
      if (wasActive) this.sql.exec("UPDATE game SET epoch=epoch+1, active_device=NULL WHERE id=1");
      return this.newDevice("owner", sub, undefined, sref);
    });
    return { ok: true, ...device, revoked, revokedCodes, operatorChanged: wasActive };
  }

  /**
   * Same-account second operator (no fresh sign-in, by owner decision): a device with the LOWER
   * `operator` role. It can run the game and take the seat, but cannot revoke, mint, release,
   * finish or end (see `handleLogged` / `handleAdmin`), so a stolen session cannot outrun owner
   * recovery. Nothing is revoked. Refused for `selfOperatorCooldownMs` after a recovery: owner
   * devices are only ever created at room creation and by recovery, so a second row marks one.
   */
  addOperatorDevice(
    sub: string,
    sref = `unbound:${sub}`,
  ): Result<{ deviceId: string; token: string }> {
    if (!RoomCore.exists(this.sql)) return fail("ROOM_CLOSED");
    const room = this.room();
    if (room.status !== "active") return fail("ROOM_CLOSED");
    if (!ctEqual(sha256Hex(room.owner_sub), sha256Hex(sub))) return fail("FORBIDDEN");
    const now = this.env.now();
    const owners = this.one<{ n: number; newest: number }>(
      "SELECT COUNT(*) AS n, MAX(created_at) AS newest FROM devices WHERE role='owner'",
    );
    if (owners && owners.n > 1 && now - owners.newest < LIMITS.selfOperatorCooldownMs) {
      return fail("RATE_LIMITED");
    }
    if (this.count("privileged") >= LIMITS.privileged) return fail("ROOM_FULL");
    try {
      const device = this.env.tx(() => this.newDevice("operator", sub, undefined, sref));
      return { ok: true, ...device };
    } catch {
      // A room created before the `operator` role existed still has the old CHECK on devices.role:
      // a clear, non-retryable answer instead of a 500 (the owner restarts the room).
      return fail("ROOM_TOO_OLD");
    }
  }

  /**
   * Flow A: an owner or the active operator registers the viewer device a display is waiting
   * for. The display generated its own token and sent only the hash, so no plaintext token is
   * ever stored. The caller's principal must be the device's account (a stolen device token
   * alone is not enough).
   */
  pairViewer(
    callerToken: string,
    sub: string,
    tokenHash: string,
  ): Result<{ deviceId: string; title: string; hostLabel: string }> {
    if (!RoomCore.exists(this.sql)) return fail("ROOM_CLOSED");
    if (this.room().status !== "active") return fail("ROOM_CLOSED");
    const caller = this.authenticate(callerToken);
    if (!caller || caller.role === "viewer" || caller.role === "operator") return fail("FORBIDDEN");
    if (this.device(caller.deviceId)?.sub !== sub) return fail("FORBIDDEN");
    if (caller.role !== "owner" && this.gameRow().active_device !== caller.deviceId) {
      return fail("FORBIDDEN");
    }
    if (this.count("viewer") >= LIMITS.viewers) return fail("ROOM_FULL");
    if (this.one("SELECT 1 FROM devices WHERE token_hash=?", tokenHash)) return fail("INTERNAL");
    const { deviceId } = this.env.tx(() => this.newDevice("viewer", null, tokenHash));
    return { ok: true, deviceId, ...this.identity(caller.deviceId) };
  }

  /**
   * What a display shows before it attaches (the display-side confirm step): the quiz title,
   * which is public to every viewer anyway, and the host device's label (may be empty).
   */
  private identity(hostDeviceId?: string): { title: string; hostLabel: string } {
    const title = (JSON.parse(this.room().quiz_json) as { title?: string }).title ?? "";
    const host =
      hostDeviceId ??
      this.one<{ device_id: string }>(
        "SELECT device_id FROM devices WHERE role='owner' AND revoked_at IS NULL ORDER BY created_at LIMIT 1",
      )?.device_id;
    return { title, hostLabel: (host ? this.device(host)?.label : "") ?? "" };
  }

  /** Expiry step one: refuse everything new synchronously, before any await. */
  markClosed(): void {
    if (!RoomCore.exists(this.sql)) return;
    const now = this.env.now();
    this.env.tx(() => {
      this.sql.exec(
        "UPDATE room SET status='closed', closed_at=? WHERE id=1 AND status='active'",
        now,
      );
      this.sql.exec("UPDATE codes SET revoked_at=? WHERE revoked_at IS NULL", now);
    });
  }

  /** Undoes a mint whose Registry route could not be written, including its command-log entry. */
  failMint(deviceId: string, commandId: string, code: string): string {
    this.env.tx(() => {
      this.sql.exec("DELETE FROM codes WHERE code=?", code);
      this.sql.exec("DELETE FROM commands WHERE device_id=? AND command_id=?", deviceId, commandId);
    });
    return this.nack(commandId, "INTERNAL");
  }

  /** Revokes a code whose Registry route could not be written (it would be unusable anyway). */
  revokeCode(code: string): void {
    if (!RoomCore.exists(this.sql)) return;
    this.sql.exec(
      "UPDATE codes SET revoked_at=? WHERE code=? AND revoked_at IS NULL",
      this.env.now(),
      code,
    );
  }

  /** Revokes a device minted for a pairing that then lost its race. */
  discardDevice(deviceId: string): void {
    if (!RoomCore.exists(this.sql)) return;
    this.sql.exec(
      "UPDATE devices SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL",
      this.env.now(),
      deviceId,
    );
  }

  // -------------------------------------------------------------------------------------------
  // Projections. Everything is rebuilt from SQLite; nothing authoritative lives in memory.

  private publicView(game: RoomGame, now: number): PublicView {
    const a = game.appearance;
    const full = createSessionView(
      game.session,
      0,
      a.themeMode,
      "",
      a.backgroundDim,
      a.reducedMotion,
      a.backgroundColor,
      a.accentColor,
      a.focusColor,
      game.verdict,
      a.panelOpacity,
      a.presenterScale,
      now,
    );
    // Language is per display in a room: viewers pick their own, so it is never part of the view.
    const { quiz: _quiz, seq: _seq, language: _language, ...view } = full;
    return view as PublicView;
  }

  private privPayload(
    deviceId: string,
    role: Role,
    row: GameRow,
    game: RoomGame,
    now: number,
  ): Priv {
    const { quiz: _quiz, ...session } = game.session.toState(now);
    const isActive = row.active_device === deviceId;
    const devices = rowsOf<DeviceRow>(
      this.sql,
      "SELECT * FROM devices WHERE revoked_at IS NULL ORDER BY created_at, device_id",
    ).map((d) => ({
      deviceId: d.device_id,
      label: d.label,
      role: d.role,
      connected: this.env.presence.connected(d.device_id),
    }));
    const kinds =
      role === "owner"
        ? ["viewer", "privileged"]
        : isActive && role === "co_host"
          ? ["viewer"]
          : [];
    const codes = rowsOf<CodeRow>(
      this.sql,
      "SELECT * FROM codes WHERE revoked_at IS NULL AND expires_at>? AND uses<max_uses",
      now,
    )
      .filter((c) => kinds.includes(c.kind))
      .map((c) => ({
        code: c.code,
        kind: c.kind,
        expiresAt: c.expires_at,
        uses: c.uses,
        maxUses: c.max_uses,
      }));
    return {
      session,
      verdict: game.verdict,
      canUndo: game.session.canUndo(),
      devices,
      codes,
      // The hard cap: idle expiry (12 h without a command) can only come earlier.
      roomExpiresAt: this.room().created_at + LIMITS.hardMs,
    };
  }

  private encodeViewer(frame: ViewerFrame): string {
    const parsed = viewerFrameSchema.safeParse(frame);
    if (!parsed.success) throw new OutboundError("viewer frame failed strict validation");
    const text = JSON.stringify(parsed.data);
    if (byteLength(text) > (frame.t === "snapshot" ? LIMITS.snapshotBytes : LIMITS.stateBytes)) {
      throw new OutboundError("viewer frame too large");
    }
    return text;
  }

  private encodePriv(frame: PrivFrame): string {
    const parsed = privFrameSchema.safeParse(frame);
    if (!parsed.success) throw new OutboundError("privileged frame failed validation");
    return JSON.stringify(parsed.data);
  }

  /** One string per revision, shared by every viewer socket. */
  viewerState(): string {
    const now = this.env.now();
    const row = this.gameRow();
    const game = this.loadGame(this.room(), row);
    return this.encodeViewer({
      t: "state",
      rev: row.revision,
      serverNow: now,
      view: this.publicView(game, now),
    });
  }

  privState(deviceId: string): string {
    const now = this.env.now();
    const room = this.room();
    const row = this.gameRow();
    const game = this.loadGame(room, row);
    const dev = this.device(deviceId);
    if (!dev) throw new OutboundError("unknown device");
    return this.encodePriv({
      t: "state",
      rev: row.revision,
      serverNow: now,
      view: this.publicView(game, now),
      priv: this.privPayload(deviceId, dev.role, row, game, now),
    });
  }

  operatorFrame(): string {
    const row = this.gameRow();
    return this.encodePriv({ t: "operator", epoch: row.epoch, deviceId: row.active_device });
  }

  /** Full snapshot; the quiz is omitted when the client already holds this revision. */
  snapshot(deviceId: string, clientQuizRev?: string): string {
    const now = this.env.now();
    const room = this.room();
    const row = this.gameRow();
    const game = this.loadGame(room, row);
    const dev = this.device(deviceId);
    if (!dev) throw new OutboundError("unknown device");
    const common = {
      features: [...FEATURES],
      rev: row.revision,
      epoch: row.epoch,
      serverNow: now,
      self: { deviceId, role: dev.role },
      operator: { deviceId: row.active_device },
      view: this.publicView(game, now),
    };
    if (dev.role === "viewer") {
      return this.encodeViewer({
        t: "snapshot",
        ...common,
        quizRev: room.public_rev,
        ...(clientQuizRev === room.public_rev ? {} : { quiz: toAudienceQuiz(game.session.quiz) }),
      });
    }
    return this.encodePriv({
      t: "snapshot",
      ...common,
      quizRev: room.quiz_rev,
      ...(clientQuizRev === room.quiz_rev ? {} : { quiz: this.quizWire(room) }),
      priv: this.privPayload(deviceId, dev.role, row, game, now),
    });
  }

  closedFrame(reason: string): string {
    return JSON.stringify({ t: "closed", reason });
  }

  // -------------------------------------------------------------------------------------------
  // Frame handling (§2.4). Fully synchronous between the read and the write.

  private nack(id: string, code: ErrorCode): string {
    const row = this.gameRow();
    return JSON.stringify({ t: "nack", id, code, rev: row.revision, epoch: row.epoch });
  }

  private ack(id: string, rev: number, replay: boolean): string {
    return JSON.stringify({ t: "ack", id, rev, replay });
  }

  handleFrame(deviceId: string, raw: string): Outcome {
    if (!RoomCore.exists(this.sql)) {
      return { reply: [], close: { code: CLOSE.closed, reason: "closed" } };
    }
    const dev = this.device(deviceId);
    if (!dev || dev.revoked_at !== null || this.stale(dev)) {
      return { reply: [], close: { code: CLOSE.revoked, reason: "revoked" } };
    }
    const isViewer = dev.role === "viewer";
    const policy: Outcome = { reply: [], close: { code: CLOSE.policy, reason: "policy" } };
    if (byteLength(raw) > LIMITS.frameBytes) return policy;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return isViewer ? policy : { reply: [this.nack("", "BAD_MESSAGE")] };
    }
    const parsed = clientFrameSchema.safeParse(json);
    // A viewer may send nothing but `resume`; anything else, valid or not, ends the socket.
    if (isViewer && (!parsed.success || parsed.data.t !== "resume")) return policy;
    if (!parsed.success) return { reply: [this.nack("", "BAD_MESSAGE")] };
    const frame = parsed.data;

    const room = this.room();
    if (room.status === "closed") {
      return isViewer
        ? { reply: [this.closedFrame("closed")], close: { code: CLOSE.closed, reason: "closed" } }
        : { reply: [this.nack("id" in frame ? frame.id : "", "ROOM_CLOSED")] };
    }

    const now = this.env.now();
    switch (frame.t) {
      case "resume":
        return { reply: [this.snapshot(deviceId, frame.quizRev)] };
      case "ping": {
        const row = this.gameRow();
        if (row.active_device === deviceId) this.env.presence.touch(deviceId, now);
        return {
          reply: [JSON.stringify({ t: "pong", clientNow: frame.clientNow, serverNow: now })],
        };
      }
      default:
        return this.handleLogged(dev, frame, room, now);
    }
  }

  private leaseExpired(row: GameRow, now: number): boolean {
    if (row.active_device === null) return true;
    const seen = this.env.presence.lastSeen(row.active_device);
    return seen === null || seen <= now - LIMITS.leaseMs;
  }

  private handleLogged(
    dev: DeviceRow,
    frame: Exclude<ClientFrame, { t: "resume" } | { t: "ping" }>,
    room: RoomRow,
    now: number,
  ): Outcome {
    const { id } = frame;
    const hashInput: Record<string, unknown> = { ...frame };
    delete hashInput["id"];
    const payloadHash = sha256Hex(canon(hashInput));
    // Step 4: idempotency first, keyed by (device, id) and checked against the payload.
    const logged = this.one<{ payload_hash: string; revision: number }>(
      "SELECT payload_hash, revision FROM commands WHERE device_id=? AND command_id=?",
      dev.device_id,
      id,
    );
    if (logged) {
      return logged.payload_hash === payloadHash
        ? { reply: [this.ack(id, logged.revision, true)] }
        : { reply: [this.nack(id, "ID_REUSED")] };
    }
    const row = this.gameRow();
    const rejected = (code: ErrorCode): Outcome => ({ reply: [this.nack(id, code)] });
    const log = (revision: number): void => {
      this.sql.exec(
        "INSERT INTO commands VALUES(?,?,?,?,?)",
        dev.device_id,
        id,
        payloadHash,
        revision,
        now,
      );
      const last = this.one<{ m: number }>("SELECT MAX(rowid) AS m FROM commands")?.m ?? 0;
      if (last % 64 === 0) {
        // M6: a log entry must outlive any retry. Prune by count AND age, so a burst of
        // commands cannot evict the id of a still-retrying takeover or mint.
        this.sql.exec(
          "DELETE FROM commands WHERE rowid <= ? AND created_at < ?",
          last - 256,
          now - LIMITS.replayMs,
        );
      }
    };

    switch (frame.t) {
      case "cmd": {
        if (row.active_device === dev.device_id) this.env.presence.touch(dev.device_id, now);
        if (row.active_device !== dev.device_id || frame.epoch !== row.epoch) {
          return rejected("STALE_EPOCH");
        }
        if (frame.rev !== row.revision) return rejected("REVISION_CONFLICT");
        const game = this.loadGame(room, row);
        // The self-minted operator runs the game but cannot end it early or wipe it.
        if (
          dev.role === "operator" &&
          (frame.c.type === "finish_early" || frame.c.type === "restart")
        ) {
          return rejected("FORBIDDEN");
        }
        if (!applyCommand(game, frame.c, now)) return rejected("INVALID_TRANSITION");
        const revision = row.revision + 1;
        this.env.tx(() => {
          this.sql.exec(
            "UPDATE game SET revision=?, session_json=?, verdict_json=?, appearance_json=?, last_cmd_at=? WHERE id=1",
            revision,
            this.sessionJson(game, now),
            game.verdict ? JSON.stringify(game.verdict) : null,
            JSON.stringify(game.appearance),
            now,
          );
          log(revision);
        });
        return { reply: [this.ack(id, revision, false)], broadcast: "game" };
      }
      case "takeover": {
        const mayAlways = dev.role === "owner" || dev.role === "operator";
        if (!mayAlways && !this.leaseExpired(row, now)) return rejected("FORBIDDEN");
        if (frame.expectEpoch !== row.epoch) return rejected("STALE_EPOCH");
        if (row.active_device === dev.device_id) return rejected("INVALID_TRANSITION");
        this.env.tx(() => {
          this.sql.exec("UPDATE game SET epoch=epoch+1, active_device=? WHERE id=1", dev.device_id);
          log(row.revision);
        });
        this.env.presence.touch(dev.device_id, now);
        return { reply: [this.ack(id, row.revision, false)], operator: true, broadcast: "priv" };
      }
      case "release": {
        if (dev.role === "operator") return rejected("FORBIDDEN");
        if (row.active_device !== dev.device_id || frame.epoch !== row.epoch) {
          return rejected("STALE_EPOCH");
        }
        this.env.tx(() => {
          this.sql.exec("UPDATE game SET epoch=epoch+1, active_device=NULL WHERE id=1");
          log(row.revision);
        });
        return { reply: [this.ack(id, row.revision, false)], operator: true, broadcast: "priv" };
      }
      case "admin":
        return this.handleAdmin(dev, frame.a, row, now, id, log);
    }
  }

  private handleAdmin(
    dev: DeviceRow,
    action: AdminAction,
    row: GameRow,
    now: number,
    id: string,
    log: (revision: number) => void,
  ): Outcome {
    const isOwner = dev.role === "owner";
    const isActiveCoHost = dev.role === "co_host" && row.active_device === dev.device_id;
    const manage = isOwner || isActiveCoHost;
    const done = (extra: Partial<Outcome> = {}): Outcome => ({
      reply: [this.ack(id, row.revision, false)],
      broadcast: "priv",
      ...extra,
    });
    const no = (code: ErrorCode): Outcome => ({ reply: [this.nack(id, code)] });

    switch (action.type) {
      case "label": {
        if (!manage) return no("FORBIDDEN");
        const target = this.device(action.deviceId);
        if (!target || target.revoked_at !== null) return no("INVALID_TRANSITION");
        this.env.tx(() => {
          this.sql.exec(
            "UPDATE devices SET label=? WHERE device_id=?",
            action.label,
            action.deviceId,
          );
          log(row.revision);
        });
        return done();
      }
      case "revoke": {
        if (!manage) return no("FORBIDDEN");
        const target = this.device(action.deviceId);
        if (target?.device_id === dev.device_id) return no("INVALID_TRANSITION");
        // Disconnecting something that is already gone is the state the host asked for: ack, no-op
        // (a stale list on a second phone must not turn into an error).
        if (!target || target.revoked_at !== null) {
          log(row.revision);
          return done();
        }
        if (!(isOwner || (isActiveCoHost && target.role === "viewer"))) return no("FORBIDDEN");
        const wasActive = row.active_device === target.device_id;
        this.env.tx(() => {
          this.sql.exec("UPDATE devices SET revoked_at=? WHERE device_id=?", now, target.device_id);
          if (wasActive)
            this.sql.exec("UPDATE game SET epoch=epoch+1, active_device=NULL WHERE id=1");
          log(row.revision);
        });
        return done({
          kick: [{ deviceId: target.device_id, code: CLOSE.revoked }],
          ...(wasActive ? { operator: true as const } : {}),
        });
      }
      case "mint": {
        if (action.kind === "privileged" ? !isOwner : !manage) return no("FORBIDDEN");
        const live =
          this.one<{ n: number }>(
            "SELECT COUNT(*) AS n FROM codes WHERE revoked_at IS NULL AND expires_at>? AND uses<max_uses",
            now,
          )?.n ?? 0;
        if (live >= LIMITS.liveCodes) return no("ROOM_FULL");
        const kind = action.kind;
        const code = newCode(8);
        const expiresAt =
          now + (kind === "viewer" ? LIMITS.viewerCodeTtlMs : LIMITS.privilegedCodeTtlMs);
        this.env.tx(() => {
          this.sql.exec(
            "INSERT INTO codes VALUES(?,?,?,0,?,NULL)",
            code,
            kind,
            expiresAt,
            kind === "viewer" ? LIMITS.viewers : 1,
          );
          log(row.revision);
        });
        return done({ registry: [{ op: "register", code, kind, expiresAt }], mint: { code, id } });
      }
      case "revoke_viewers": {
        if (!manage) return no("FORBIDDEN");
        const viewers = rowsOf<{ device_id: string }>(
          this.sql,
          "SELECT device_id FROM devices WHERE role='viewer' AND revoked_at IS NULL",
        );
        const codes = rowsOf<{ code: string }>(
          this.sql,
          "SELECT code FROM codes WHERE kind='viewer' AND revoked_at IS NULL",
        );
        this.env.tx(() => {
          this.sql.exec(
            "UPDATE devices SET revoked_at=? WHERE role='viewer' AND revoked_at IS NULL",
            now,
          );
          this.sql.exec(
            "UPDATE codes SET revoked_at=? WHERE kind='viewer' AND revoked_at IS NULL",
            now,
          );
          log(row.revision);
        });
        return done({
          kick: viewers.map((v) => ({ deviceId: v.device_id, code: CLOSE.revoked })),
          registry: codes.map((c) => ({ op: "revoke" as const, code: c.code })),
        });
      }
      case "close": {
        if (!isOwner) return no("FORBIDDEN");
        const alarmAt = now + LIMITS.closeDeleteMs;
        this.env.tx(() => {
          this.sql.exec("UPDATE room SET status='closed', closed_at=? WHERE id=1", now);
          this.sql.exec("UPDATE codes SET revoked_at=? WHERE revoked_at IS NULL", now);
          log(row.revision);
        });
        return {
          reply: [this.ack(id, row.revision, false)],
          closeAll: true,
          registry: [{ op: "closeRoom" }],
          alarmAt,
        };
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Expiry (§2.9). The DO runs the deletion steps; the core only decides.

  onAlarm(): { action: "reschedule"; at: number } | { action: "delete" } | { action: "none" } {
    if (!RoomCore.exists(this.sql)) return { action: "none" };
    const now = this.env.now();
    const room = this.room();
    if (room.status === "closed") return { action: "delete" };
    const row = this.gameRow();
    if (now - row.last_cmd_at < LIMITS.idleMs && now < room.created_at + LIMITS.hardMs) {
      return {
        action: "reschedule",
        at: Math.min(row.last_cmd_at + LIMITS.idleMs, room.created_at + LIMITS.hardMs),
      };
    }
    return { action: "delete" };
  }

  // -------------------------------------------------------------------------------------------
  // Room media (design 4.6). One rule: a device may fetch a name iff the projection the server
  // builds for its role at the current revision references it.

  /** Does the quiz show any library image at all? (Decides whether the room holds pins.) */
  hasMedia(): boolean {
    if (!RoomCore.exists(this.sql)) return false;
    const room = this.room();
    return quizRefs(this.loadGame(room, this.gameRow()).session.quiz).length > 0;
  }

  /**
   * Allows or refuses one image read. Viewers (and displays) get the PUBLIC refs (open question,
   * options, and the answer only after reveal); a privileged device gets every ref of the quiz,
   * presenter notes included. Every refusal is the same `FORBIDDEN` (no oracle on what exists).
   * Allowed reads spend the lifetime budget of the device's class (audience or privileged). Synchronous: no await between read and write.
   */
  mediaAccess(
    deviceId: string,
    name: string,
  ):
    | { ok: true; ownerSub: string }
    | { ok: false; code: "ROOM_CLOSED" | "FORBIDDEN" | "RATE_LIMITED" } {
    if (!RoomCore.exists(this.sql)) return { ok: false, code: "ROOM_CLOSED" };
    const room = this.room();
    if (room.status !== "active") return { ok: false, code: "ROOM_CLOSED" };
    const dev = this.device(deviceId);
    if (!dev || dev.revoked_at !== null || this.stale(dev) || !MEDIA_NAME.test(name)) {
      return { ok: false, code: "FORBIDDEN" };
    }
    const now = this.env.now();
    const game = this.loadGame(room, this.gameRow());
    const refs =
      dev.role === "viewer"
        ? publicRefs(this.publicView(game, now), game.session.quiz)
        : quizRefs(game.session.quiz);
    if (!refs.includes(name)) return { ok: false, code: "FORBIDDEN" };
    // Two lifetime budgets: viewers/displays (the audience, can be many) and privileged devices
    // (few, trusted) never drain each other, so a busy audience cannot blind the operator.
    // The counter rows are created by the first read (a missing row is 0); no DDL change for old rooms.
    const privileged = dev.role !== "viewer";
    const [table, cap] = privileged
      ? (["media_budget_priv", LIMITS.mediaPerRoomPrivileged] as const)
      : (["media_budget", LIMITS.mediaPerRoom] as const);
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY CHECK(id=1), gets INTEGER NOT NULL)`,
    );
    const gets = this.one<{ gets: number }>(`SELECT gets FROM ${table} WHERE id=1`)?.gets ?? 0;
    if (gets >= cap) return { ok: false, code: "RATE_LIMITED" };
    this.sql.exec(
      `INSERT INTO ${table}(id,gets) VALUES(1,1) ON CONFLICT(id) DO UPDATE SET gets=gets+1`,
    );
    return { ok: true, ownerSub: room.owner_sub };
  }

  /** Pure read for the Worker's 404 path; never writes. */
  isLive(): boolean {
    return RoomCore.exists(this.sql);
  }

  ownerSub(): string {
    return this.room().owner_sub;
  }

  status(): "active" | "closed" {
    return this.room().status;
  }
}
