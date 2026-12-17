import { ArenaRound } from "../src/core/arena";
import { parseQuiz } from "../src/core/quiz";
import { playerFrameSchema } from "../src/contracts/arena";
import { ARENA_PROTOCOL, type ArenaState, type ArenaRole } from "../src/contracts/arena-transport";
import { CLOSE, LIMITS, TOKEN_PREFIX } from "./protocol";
import {
  arenaCreateSchema,
  arenaJoinBodySchema,
  resultFrames,
  arenaHostSchema,
} from "./arena-protocol";
import { base64Url, newCode, newToken, sha256Hex, TOKEN_PATTERN } from "./util";
import { tryClose, trySend, spend, PRIV_BUDGET, VIEWER_BUDGET, type Budget } from "./sockets";
import type { RoomCore, RegistryOp } from "./room-core";

interface Attachment {
  arena: true;
  role: ArenaRole;
  deviceId: string;
  b?: Budget;
  ping?: { nonce: string; at: number };
  rtt?: number;
}
interface Hooks {
  core: RoomCore;
  bind(request: Request, id: string): boolean;
  authorize(ws: WebSocket, id: string): Promise<boolean>;
  sendPriv(sends: { ws: WebSocket; deviceId: string; frame: string }[]): Promise<void>;
  registry(ops: RegistryOp[]): Promise<boolean>;
  destroy(): Promise<void>;
}
type Live = {
  code: string;
  viewerCode: string;
  seed: string;
  state: string;
  rev: number;
  idle: number;
  hard: number;
  flush: number | null;
};
type Results = {
  snapshot_id: string;
  sha256: string;
  json: string;
  claimed_at: number | null;
  delete_at: number;
};
const hexId = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
const error = (code: string, status = 200) => Response.json({ error: code }, { status });
const send = (ws: WebSocket, frame: unknown) => trySend(ws, JSON.stringify(frame));
const host = (a: Attachment) => a.role === "owner" || a.role === "operator";
/** Client-delayed pongs can inflate measured RTT: cap the credit at 25 ms (elapsedTime uses rtt/2). */
const RTT_CREDIT_CAP_MS = 50;
/** A pong later than this is anomalous and contributes no RTT credit. */
const RTT_MAX_MS = 5_000;

function admissionToken(seed: string, key: string): string {
  const digest = sha256Hex("arena-admission:" + seed + ":" + key);
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) bytes[i] = Number.parseInt(digest.slice(i * 2, i * 2 + 2), 16);
  return base64Url(bytes);
}

/** Called under the Room input gate. Async HMAC initialization and joins must never
 * interleave with another admission, a reveal, recovery or account erasure. */
export class ArenaRoom {
  private ctx: DurableObjectState;
  private hooks: Hooks;
  private live: Live | null = null;
  private round: ArenaRound | null = null;
  private results: Results | null = null;
  constructor(ctx: DurableObjectState, hooks: Hooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }
  private get sql() {
    return this.ctx.storage.sql;
  }
  private get roomId() {
    return this.ctx.id.toString();
  }
  /** Drop cached state after a failed durable write: the next request reloads SQLite. */
  private invalidate() {
    this.live = null;
    this.round = null;
    this.results = null;
  }
  private write<T>(work: () => T): T {
    try {
      return work();
    } catch (failure) {
      this.invalidate();
      throw failure;
    }
  }
  private async writeAsync<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (failure) {
      this.invalidate();
      throw failure;
    }
  }
  exists() {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='arena'").toArray().length > 0;
  }
  private async load() {
    if (this.live || this.results) return;
    this.results = this.sql.exec<Results>("SELECT * FROM results").toArray()[0] ?? null;
    if (this.results) return;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS arena_joins(key_hash TEXT PRIMARY KEY, pid TEXT NOT NULL)",
    );
    // Compact accepted-answer rows: one primary-keyed record per question and participant.
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS q_pending(q TEXT NOT NULL,pid TEXT NOT NULL,seq INTEGER NOT NULL,stored INTEGER NOT NULL,elapsed INTEGER NOT NULL,PRIMARY KEY(q,pid)) WITHOUT ROWID",
    );
    const live = this.sql.exec<Live>("SELECT * FROM arena CROSS JOIN q_answers").toArray()[0];
    const room = this.sql
      .exec<{ quiz_json: string; quiz_rev: string }>("SELECT quiz_json,quiz_rev FROM room")
      .toArray()[0];
    if (!live || !room) throw new Error("missing arena");
    const { quiz_json, quiz_rev } = room;
    const state = JSON.parse(live.state) as ReturnType<ArenaRound["checkpoint"]>;
    const round = await ArenaRound.create(
      parseQuiz(JSON.parse(quiz_json), "arena"),
      quiz_rev,
      state.settings,
      Uint8Array.from(new TextEncoder().encode(live.seed)),
    );
    const q = state.index >= 0 ? "q" + String(state.index).padStart(3, "0") : null;
    this.migrateLegacyPending(q);
    const pending = (
      q
        ? this.sql
            .exec<{ pid: string; stored: number | string; elapsed: number }>(
              "SELECT pid,stored,elapsed FROM q_pending WHERE q=? ORDER BY seq",
              q,
            )
            .toArray()
        : []
    ).map((row): [string, [number | number[], number]] => {
      let stored: number | number[];
      if (typeof row.stored === "number") stored = row.stored;
      else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.stored);
        } catch {
          throw new Error("corrupt arena pending");
        }
        if (
          !Array.isArray(parsed) ||
          !parsed.every((value) => typeof value === "number" && Number.isInteger(value))
        ) {
          throw new Error("corrupt arena pending");
        }
        stored = parsed;
      }
      return [row.pid, [stored, row.elapsed]];
    });
    this.round = round.restore(state, pending);
    this.live = live;
  }
  /** Migrate rooms created before compact pending rows: one atomic copy, then ignore old JSON. */
  private migrateLegacyPending(q: string | null) {
    const columns = this.sql
      .exec<{ name: string }>("PRAGMA table_info(q_answers)")
      .toArray()
      .map((row) => row.name);
    if (!columns.includes("pending")) return;
    const old = this.sql
      .exec<{ pending: string | null }>("SELECT pending FROM q_answers")
      .toArray()[0]?.pending;
    if (!old || old === "[]") return;
    let entries: [string, [number, number]][];
    try {
      entries = JSON.parse(old) as [string, [number, number]][];
    } catch {
      throw new Error("corrupt arena pending");
    }
    if (!Array.isArray(entries)) throw new Error("corrupt arena pending");
    this.ctx.storage.transactionSync(() => {
      if (q) {
        entries.forEach(([pid, value], seq) => {
          if (!Array.isArray(value) || value.length !== 2) throw new Error("corrupt arena pending");
          this.sql.exec(
            "INSERT OR IGNORE INTO q_pending(q,pid,seq,stored,elapsed) VALUES(?,?,?,?,?)",
            q,
            pid,
            seq,
            Array.isArray(value[0]) ? JSON.stringify(value[0]) : value[0],
            value[1],
          );
        });
      }
      this.sql.exec("UPDATE q_answers SET pending='[]'");
    });
  }
  async create(request: Request) {
    const token = request.headers.get("x-device-token") ?? "";
    const sub = request.headers.get("x-room-sub") ?? "";
    const sref = request.headers.get("x-room-sref") ?? "";
    if (!sub || !sref || !TOKEN_PATTERN.test(token)) return error("FORBIDDEN");
    const replay = this.hooks.core.isLive();
    let deviceId: string;
    if (replay) {
      const owner = this.hooks.core.authenticate(token);
      if (!this.exists() || owner?.role !== "owner" || this.hooks.core.ownerSub() !== sub)
        return error("CONFLICT");
      await this.load();
      if (!this.live || Date.now() >= Math.min(this.live.idle, this.live.hard))
        return error("ROOM_CLOSED");
      deviceId = owner.deviceId;
    } else {
      const parsed = arenaCreateSchema.safeParse(await request.json());
      if (!parsed.success) return error("QUIZ_INVALID");
      const { quiz, settings } = parsed.data;
      for (const theme of quiz.themes) for (const q of theme.questions) delete q.notes;
      const wire = JSON.stringify(quiz);
      const seed = hexId();
      const round = await ArenaRound.create(
        parseQuiz(quiz, "arena"),
        sha256Hex(wire),
        settings,
        Uint8Array.from(new TextEncoder().encode(seed)),
      );
      const now = Date.now(),
        hard = now + LIMITS.hardMs,
        idle = now + LIMITS.idleMs;
      const code = newCode(8);
      let viewerCode = newCode(8);
      while (viewerCode === code) viewerCode = newCode(8);
      const state = JSON.stringify(round.checkpoint());
      deviceId = this.ctx.storage.transactionSync(() => {
        const id = this.hooks.core.initArena(sub, sref, token, wire, now);
        this.sql.exec(
          "CREATE TABLE arena(code TEXT,viewerCode TEXT,seed TEXT,state TEXT,rev INTEGER,idle INTEGER,hard INTEGER)",
        );
        // The hot rows contain only the current question and compact answer records.
        this.sql.exec("CREATE TABLE q_answers(flush INTEGER)");
        this.sql.exec("INSERT INTO q_answers VALUES(NULL)");
        this.sql.exec(
          "CREATE TABLE q_pending(q TEXT NOT NULL,pid TEXT NOT NULL,seq INTEGER NOT NULL,stored INTEGER NOT NULL,elapsed INTEGER NOT NULL,PRIMARY KEY(q,pid)) WITHOUT ROWID",
        );
        this.sql.exec("CREATE TABLE players(pid TEXT PRIMARY KEY, token_hash TEXT UNIQUE)");
        this.sql.exec("CREATE TABLE arena_joins(key_hash TEXT PRIMARY KEY, pid TEXT NOT NULL)");
        this.sql.exec(
          "CREATE TABLE results(snapshot_id TEXT PRIMARY KEY,sha256 TEXT,json TEXT,claimed_at INTEGER,delete_at INTEGER)",
        );
        this.sql.exec(
          "INSERT INTO arena VALUES(?,?,?,?,0,?,?)",
          code,
          viewerCode,
          seed,
          state,
          idle,
          hard,
        );
        return id;
      });
      this.live = { code, viewerCode, seed, state, rev: 0, idle, hard, flush: null };
      this.round = round;
      await this.writeAsync(() => this.schedule());
    }
    const { code, viewerCode, hard: expiresAt } = this.live;
    if (
      !(await this.hooks.registry(
        [code, viewerCode].map((c) => ({
          op: "register",
          code: "arena:" + c,
          kind: "viewer",
          expiresAt,
        })),
      ))
    ) {
      // A failed retry must never destroy a game that is already in use.
      if (!replay) await this.hooks.destroy();
      return error("INTERNAL");
    }
    return Response.json(
      { roomId: this.roomId, deviceId, code, viewerCode, expiresAt },
      { status: replay ? 200 : 201 },
    );
  }
  async join(request: Request, viewer: boolean) {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return error("BAD_MESSAGE", 400);
    }
    const parsed = arenaJoinBodySchema.safeParse(raw);
    if (!parsed.success) return error("CODE_INVALID", 400);
    const { code, key } = parsed.data;
    const now = Date.now();
    if (!(await this.advance(now))) return error("ended", 409);
    const live = this.live;
    if (!live || !this.round) return error("ended", 409);
    if (code !== (viewer ? live.viewerCode : live.code)) return error("CODE_INVALID", 400);
    const base = { roomId: this.roomId, expiresAt: live.hard };
    if (viewer) {
      const device = this.hooks.core.arenaViewer();
      return device ? Response.json({ ...base, token: device.token }) : error("full", 409);
    }
    const keyHash = key ? sha256Hex(key) : null;
    if (key && keyHash) {
      const existing = this.sql
        .exec<{ pid: string }>("SELECT pid FROM arena_joins WHERE key_hash=?", keyHash)
        .toArray()[0];
      if (existing) {
        const replay = await this.round.join(existing.pid, now);
        if ("reason" in replay) return error(replay.reason, 409);
        return Response.json({
          ...base,
          ...replay,
          token: admissionToken(live.seed, key),
        });
      }
    }
    const pid = hexId(),
      token = key ? admissionToken(live.seed, key) : newToken();
    const reply = await this.round.join(pid, now);
    if ("reason" in reply) return error(reply.reason, 409);
    this.write(() => {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO players VALUES(?,?)", pid, sha256Hex(token));
        if (keyHash) this.sql.exec("INSERT INTO arena_joins VALUES(?,?)", keyHash, pid);
        this.save(now, true);
      });
    });
    await this.writeAsync(() => this.schedule());
    return Response.json({ ...base, ...reply, token });
  }
  private save(now: number, coalesce = false) {
    const live = this.live;
    if (!live || !this.round) return;
    if (coalesce) live.flush ??= now + 500;
    else live.flush = null;
    live.state = JSON.stringify(this.round.checkpoint());
    this.sql.exec("UPDATE arena SET state=?,rev=?,idle=?", live.state, live.rev, live.idle);
    this.sql.exec("UPDATE q_answers SET flush=?", live.flush);
    this.trimPending();
  }
  /** Drop rows for an earlier question after open/skip; accepted rows are written incrementally. */
  private trimPending() {
    const q = this.round?.pendingKey();
    if (q) this.sql.exec("DELETE FROM q_pending WHERE q<>?", q);
    else this.sql.exec("DELETE FROM q_pending");
  }
  private async schedule() {
    const l = this.live;
    let at = this.results?.delete_at;
    if (!this.results && l && this.round) {
      const { phase, startsAt, deadline } = this.round.clock();
      at = Math.min(
        l.idle,
        l.hard,
        l.flush ?? Infinity,
        phase === "read" ? startsAt : phase === "open" ? deadline + 501 : Infinity,
      );
    }
    if (at !== undefined && (await this.ctx.storage.getAlarm()) !== at)
      await this.ctx.storage.setAlarm(at);
  }
  async advance(now: number) {
    await this.load();
    if (this.results && now >= this.results.delete_at) {
      await this.remove();
      return false;
    }
    const l = this.live,
      r = this.round;
    if (!l || !r) return true;
    if (now >= Math.min(l.hard, l.idle)) {
      r.expire(l.hard <= l.idle ? "hard" : "idle", Math.min(l.hard, l.idle));
      await this.finish(now);
    } else {
      const phase = r.clock().phase;
      r.tick(now);
      const changed = phase !== r.clock().phase;
      if (changed || (l.flush !== null && now >= l.flush)) {
        if (changed) {
          l.rev++;
          this.write(() => this.ctx.storage.transactionSync(() => this.save(now)));
        } else {
          l.flush = null;
          this.write(() => this.sql.exec("UPDATE q_answers SET flush=NULL"));
        }
        await this.writeAsync(() => this.schedule());
        await this.broadcast(now);
      }
    }
    return this.hooks.core.isLive();
  }
  async alarm() {
    if (await this.advance(Date.now())) await this.schedule();
  }
  async upgrade(request: Request) {
    const now = Date.now();
    if (!(await this.advance(now))) return error("ROOM_CLOSED", 404);
    const offered = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((s) => s.trim());
    if (!offered.includes(ARENA_PROTOCOL)) return error("UNSUPPORTED_PROTOCOL", 426);
    const token = offered.find((p) => p.startsWith(TOKEN_PREFIX))?.slice(TOKEN_PREFIX.length) ?? "";
    if (!TOKEN_PATTERN.test(token)) return error("FORBIDDEN", 401);
    const device = this.hooks.core.authenticate(token);
    const pid = device
      ? undefined
      : this.sql
          .exec<{ pid: string }>("SELECT pid FROM players WHERE token_hash=?", sha256Hex(token))
          .toArray()[0]?.pid;
    const pair = new WebSocketPair(),
      ws = pair[1];
    const response = new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { "Sec-WebSocket-Protocol": ARENA_PROTOCOL },
    });
    const reject = (code: number) => {
      this.ctx.acceptWebSocket(ws, ["rejected"]);
      tryClose(ws, code, "denied");
      return response;
    };
    if ((!device && !pid) || device?.role === "co_host") return reject(CLOSE.revoked);
    const a: Attachment = {
      arena: true,
      role: device?.role ?? "player",
      deviceId: device?.deviceId ?? String(pid),
    };
    if (host(a) && !this.hooks.bind(request, a.deviceId))
      return reject(
        request.headers.get("x-room-auth") === "unavailable"
          ? CLOSE.unavailable
          : CLOSE.sessionRequired,
      );
    const tag = "dev:" + a.deviceId;
    for (const old of this.ctx.getWebSockets(tag)) {
      old.serializeAttachment(null);
      tryClose(old, CLOSE.roleChanged, "replaced");
    }
    this.ctx.acceptWebSocket(ws, [tag, host(a) ? "role:priv" : "role:" + a.role]);
    ws.serializeAttachment(a);
    await this.broadcast(now, ws);
    return response;
  }
  private async broadcast(now: number, only?: WebSocket) {
    const sends: { ws: WebSocket; deviceId: string; frame: string }[] = [];
    const frames = this.results
      ? resultFrames(this.results.snapshot_id, this.results.json, this.results.sha256)
      : [];
    for (const ws of only ? [only] : this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a?.arena) continue;
      if (this.results && host(a)) {
        for (const frame of frames) sends.push({ ws, deviceId: a.deviceId, frame });
        continue;
      }
      const r = this.round,
        l = this.live;
      if (!r || !l) continue;
      const view = a.role === "player" ? r.reconnect(a.deviceId, now) : r.projector(now);
      if (!view) {
        tryClose(ws, CLOSE.revoked, "revoked");
        continue;
      }
      const state: ArenaState = {
        t: "state",
        role: a.role,
        view,
        serverNow: now,
        rev: l.rev,
        epoch: 1,
        code: l.code,
      };
      if (host(a)) {
        state.viewerCode = l.viewerCode;
        state.roster = r.hostRoster();
        state.progress = r.hostProgress(now);
        sends.push({ ws, deviceId: a.deviceId, frame: JSON.stringify(state) });
      } else {
        send(ws, state);
        if (this.results) tryClose(ws, CLOSE.closed, "ended");
        else if (
          a.role === "player" &&
          (only || (view.phase === "open" && !a.ping && a.rtt === undefined))
        ) {
          a.ping = { nonce: hexId(), at: now };
          ws.serializeAttachment(a);
          send(ws, { t: "ping", nonce: a.ping.nonce });
        }
      }
    }
    await this.hooks.sendPriv(sends);
  }
  async message(ws: WebSocket, message: string, now: number) {
    const a = ws.deserializeAttachment() as Attachment | null;
    if (!a?.arena || !this.hooks.core.isLive() || this.hooks.core.status() !== "active") return;
    const { budget, over } = spend(a.b, now, host(a) ? PRIV_BUDGET : VIEWER_BUDGET);
    if (
      over ||
      message.length > LIMITS.frameBytes ||
      new TextEncoder().encode(message).length > LIMITS.frameBytes
    ) {
      tryClose(ws, CLOSE.policy, "rate or size");
      return;
    }
    a.b = budget;
    ws.serializeAttachment(a);
    let raw: unknown;
    try {
      raw = JSON.parse(message);
    } catch {
      raw = null;
    }
    const deny = (code = "BAD_MESSAGE", id?: string) => {
      send(ws, { t: "error", code, id });
    };
    if (!host(a)) {
      if (a.role !== "player") return deny("FORBIDDEN");
      if (
        a.ping &&
        (raw as { t?: string } | null)?.t === "pong" &&
        (raw as { nonce?: string }).nonce === a.ping.nonce
      ) {
        const delay = Math.max(0, now - a.ping.at);
        delete a.ping;
        // Client-delayed pongs could otherwise buy unlimited time credit.
        if (delay <= RTT_MAX_MS) a.rtt = Math.min(delay, RTT_CREDIT_CAP_MS);
        ws.serializeAttachment(a);
        return;
      }
      const parsed = playerFrameSchema.safeParse(raw);
      if (!parsed.success) return deny();
      const f = parsed.data;
      if (!(await this.advance(now)) || !this.round || !this.live) return;
      const r = this.round,
        l = this.live;
      if (f.t === "answer") {
        const before = r.pendingCount();
        const ack = r.answer(a.deviceId, f.q, f.r, now, a.rtt);
        if (r.pendingCount() !== before) {
          const q = r.pendingKey();
          const entry = r.pendingFor(a.deviceId);
          if (!q || !entry) {
            this.invalidate();
            throw new Error("inconsistent pending answer");
          }
          this.write(() => {
            this.ctx.storage.transactionSync(() => {
              if (l.flush === null) {
                l.flush = now + 500;
                this.sql.exec("UPDATE q_answers SET flush=?", l.flush);
              }
              this.sql.exec(
                "INSERT INTO q_pending(q,pid,seq,stored,elapsed) VALUES(?,?,?,?,?)",
                q,
                a.deviceId,
                before,
                Array.isArray(entry[0]) ? JSON.stringify(entry[0]) : entry[0],
                entry[1],
              );
            });
          });
          await this.writeAsync(() => this.schedule());
        }
        send(ws, ack);
      } else if (f.t === "rename") {
        const player = r.checkpoint().players.find((p) => p.pid === a.deviceId);
        if (!player) return deny("FORBIDDEN");
        const replay = player.replies.find(([id]) => id === f.id);
        if (replay) {
          send(ws, replay[1]);
          return;
        }
        // Bound the durable replay log, including rejected attempts across reconnects.
        if (player.replies.length >= 64) return deny("RATE_LIMITED");
        const ack = this.write(() => {
          const reply = r.rename(a.deviceId, f.id, f.nick, now);
          this.ctx.storage.transactionSync(() => this.save(now, true));
          return reply;
        });
        await this.writeAsync(() => this.schedule());
        send(ws, ack);
      } else deny("FORBIDDEN");
      return;
    }
    const parsed = arenaHostSchema.safeParse(raw);
    if (!parsed.success) return deny();
    if (!this.hooks.core.isActive(a.deviceId) || !(await this.hooks.authorize(ws, a.deviceId)))
      return;
    if (!(await this.advance(now))) return;
    const f = parsed.data;
    if (f.t === "close" || f.t === "results_discard") {
      if (a.role !== "owner") return deny("FORBIDDEN");
    }
    if (this.results) {
      const s = this.results;
      if (f.t === "close") {
        await this.shorten(now);
        return;
      }
      if (f.t === "cmd") return deny("ROOM_CLOSED", f.command.id);
      if (f.snapshotId !== s.snapshot_id || (f.t === "results_ack" && f.sha256 !== s.sha256)) {
        send(ws, { t: "results_error", code: "RESULTS_MISMATCH" });
        return;
      }
      if (f.t === "results_discard") {
        await this.remove();
        return;
      }
      s.claimed_at ??= now;
      await this.shorten(s.claimed_at, s.claimed_at);
      send(ws, { t: "results_acked", snapshotId: s.snapshot_id, claimedAt: s.claimed_at });
      return;
    }
    const l = this.live,
      r = this.round;
    if (!l || !r) return;
    if (f.t === "close") {
      r.expire("close", now);
      await this.finish(now, true);
      return;
    }
    if (f.t !== "cmd") {
      send(ws, { t: "results_gone" });
      return;
    }
    const { command: c } = f;
    const ack = () => send(ws, { t: "ack", id: c.id, rev: l.rev });
    const commands = r.checkpoint().commands;
    const prev = commands.find(([id]) => id === c.id);
    if (prev) {
      if (prev[1] === true) ack();
      else deny(prev[1], c.id);
      return;
    }
    if (f.epoch !== 1) return deny("STALE_EPOCH", c.id);
    if (f.rev !== l.rev) return deny("REVISION_CONFLICT", c.id);
    // Reserve space for the snapshot and always allow ending a long room.
    if (commands.length >= 4096 && c.t !== "arena_end") return deny("RATE_LIMITED", c.id);
    const result = r.command(c, now);
    if (result !== true) {
      this.write(() => this.ctx.storage.transactionSync(() => this.save(now, true)));
      await this.writeAsync(() => this.schedule());
      return deny(result, c.id);
    }
    l.rev++;
    l.idle = now + LIMITS.idleMs;
    if (r.projector(now).phase === "results") {
      await this.finish(now);
      ack();
      return;
    }
    const rename =
      c.t === "player_rename" || c.t === "player_reset_name" || c.t === "names_reset_all";
    this.write(() => {
      this.ctx.storage.transactionSync(() => {
        if (c.t === "player_kick") this.sql.exec("DELETE FROM players WHERE pid=?", c.pid);
        this.save(now, rename);
      });
    });
    await this.writeAsync(() => this.schedule());
    ack();
    if (!rename) await this.broadcast(now);
  }
  private async finish(now: number, close = false) {
    const l = this.live,
      r = this.round;
    if (!l || !r) return;
    const snapshot = r.snapshot(hexId(), now);
    const json = JSON.stringify(snapshot);
    const s = {
      snapshot_id: snapshot.snapshotId,
      sha256: sha256Hex(json),
      json,
      claimed_at: null,
      delete_at: Math.min(
        l.hard + LIMITS.hardMs,
        snapshot.endedAt + (close ? LIMITS.closeDeleteMs : LIMITS.hardMs),
      ),
    };
    this.write(() => {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          "INSERT INTO results VALUES(?,?,?,NULL,?)",
          s.snapshot_id,
          s.sha256,
          json,
          s.delete_at,
        );
        this.sql.exec("DELETE FROM players");
        this.sql.exec("DELETE FROM arena_joins");
        this.sql.exec("DELETE FROM q_pending");
        this.sql.exec("DELETE FROM q_answers");
        this.sql.exec("DELETE FROM arena");
        this.sql.exec("DELETE FROM devices WHERE role='viewer'");
        this.sql.exec("UPDATE room SET quiz_json=''");
      });
    });
    this.results = s;
    if (s.delete_at <= now) {
      this.round = null;
      this.live = null;
      await this.remove();
      return;
    }
    try {
      await this.schedule();
      await this.broadcast(now);
    } catch (failure) {
      this.invalidate();
      throw failure;
    }
    this.round = null;
    this.live = null;
    await this.hooks.registry(
      [l.code, l.viewerCode].map((c) => ({ op: "revoke", code: "arena:" + c })),
    );
  }
  private async shorten(now: number, claimedAt = this.results?.claimed_at ?? null) {
    const s = this.results;
    if (!s) return;
    const deleteAt = Math.min(s.delete_at, now + LIMITS.closeDeleteMs);
    this.write(() =>
      this.sql.exec("UPDATE results SET claimed_at=?,delete_at=?", claimedAt, deleteAt),
    );
    s.claimed_at = claimedAt;
    s.delete_at = deleteAt;
    await this.writeAsync(() => this.schedule());
  }
  private async remove() {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a?.arena && host(a)) send(ws, { t: "results_gone" });
    }
    await this.hooks.destroy();
  }
}
