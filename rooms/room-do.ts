import { ARENA_PROTOCOL, ARENA_API } from "../src/contracts/arena-transport";
import { ArenaRoom } from "./arena-do";
import type { Env, SessionState } from "./env";
import { CLOSE, LIMITS, SUBPROTOCOL, TOKEN_PREFIX, clientFrameSchema } from "./protocol";
import {
  OutboundError,
  RoomCore,
  type Outcome,
  type Presence,
  type RegistryOp,
  type Result,
} from "./room-core";
import {
  PRIV_BUDGET,
  VIEWER_BUDGET,
  expireRoom,
  firstResume,
  spend,
  tryClose,
  trySend,
  type Budget,
} from "./sockets";
import { withinOutageGrace } from "./lifecycle";
import { metric } from "./metrics";
import { TOKEN_PATTERN } from "./util";
import { FRESH_AUTH_SECONDS, isSynthetic } from "./verifier";

/** Socket attachment: small (well under 512 B) and re-validated on every frame. */
interface Attachment {
  deviceId: string;
  role: "owner" | "operator" | "co_host" | "viewer";
  lastSeen: number;
  /** Frame budget (fixed window): viewers and privileged sockets each have their own limit. */
  b?: Budget;
  /** This socket already announced itself with its first `resume` (presence pushed once). */
  seen?: true;
}

const MAX_SOCKETS_PER_DEVICE = 3;
/** A privileged device's session is re-proven alive at most this often during fan-out. */
const CHECK_TTL_MS = 60_000;
const COMMAND_FRAMES = new Set(["cmd", "takeover", "release", "admin"]);

/** `unverified`: the library answered from its own grace, not a fresh verification (never renews `checked_at`). */
type Verdict = SessionState["state"] | "unverified";
type Dead = Exclude<Verdict, "live" | "unverified">;
interface Bound {
  deviceId: string;
  sub: string;
  sref: string;
  checkedAt: number;
}
interface PrivSend {
  ws: WebSocket;
  deviceId: string;
  frame: string;
}

/** `{t, id}` of a client frame, `null` when it is not JSON (the core answers those). */
function peek(message: string): { t: string; id: string } | null {
  try {
    const frame = JSON.parse(message) as { t?: unknown; id?: unknown };
    return typeof frame.t === "string"
      ? { t: frame.t, id: typeof frame.id === "string" ? frame.id : "" }
      : null;
  } catch {
    return null;
  }
}

/**
 * Cheap, I/O-free shape check done BEFORE a frame may cost a library `check`: a frame the core
 * would refuse anyway (oversize, not JSON, wrong shape) never reaches the library. The core stays
 * the authority and answers it.
 */
function wellFormed(message: string): boolean {
  if (message.length > LIMITS.frameBytes) return false; // UTF-16 units <= bytes: a cheap upper bound first
  if (new TextEncoder().encode(message).length > LIMITS.frameBytes) return false;
  try {
    return clientFrameSchema.safeParse(JSON.parse(message)).success;
  } catch {
    return false;
  }
}

/**
 * One Room Durable Object (`newUniqueId()`). No `setTimeout`/`setInterval` (they block
 * hibernation) and no `await` between a read and its write: every handler is synchronous in
 * `RoomCore`; the only awaits here come after the commit (Registry bookkeeping).
 */
export class Room {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private cached: RoomCore | null = null;
  /** Changes whenever the constructor re-runs, i.e. after an eviction or hibernation wake. */
  private readonly bootId = crypto.randomUUID();

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    // Heartbeat answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("hb", "hb"));
  }

  private arenaRoom?: ArenaRoom;
  private get arena() {
    return (this.arenaRoom ??= new ArenaRoom(this.ctx, {
      core: this.core,
      bind: (request, id) => isSynthetic(this.env) || this.principalBinds(request, id),
      authorize: (ws, id) => this.admit(ws, id, "", true),
      sendPriv: (sends) => this.sendPriv(sends),
      registry: (ops) => this.registry(ops),
      destroy: () => this.destroy(true),
    }));
  }

  private presence(): Presence {
    const attachments = (deviceId: string): Attachment[] =>
      this.ctx
        .getWebSockets(`dev:${deviceId}`)
        .map((ws) => ws.deserializeAttachment() as Attachment | null)
        .filter((a): a is Attachment => a !== null);
    return {
      touch: (deviceId, now) => {
        for (const ws of this.ctx.getWebSockets(`dev:${deviceId}`)) {
          const att = ws.deserializeAttachment() as Attachment | null;
          if (att) ws.serializeAttachment({ ...att, lastSeen: now });
        }
      },
      lastSeen: (deviceId) => {
        const seen = attachments(deviceId).map((a) => a.lastSeen);
        return seen.length === 0 ? null : Math.max(...seen);
      },
      connected: (deviceId) => this.ctx.getWebSockets(`dev:${deviceId}`).length > 0,
    };
  }

  private get core(): RoomCore {
    this.cached ??= new RoomCore({
      sql: this.ctx.storage.sql,
      tx: (fn) => this.ctx.storage.transactionSync(fn),
      now: () => Date.now(),
      presence: this.presence(),
    });
    return this.cached;
  }

  private json(body: unknown, status = 200): Response {
    return Response.json(body, { status });
  }

  private result<T extends object>(result: Result<T>, status = 200): Response {
    if (!result.ok && result.code === "ROOM_FULL") metric("room_full");
    if (result.ok) {
      const {
        ok: _ok,
        revoked: _revoked,
        operatorChanged: _changed,
        revokedCodes: _revokedCodes,
        ...rest
      } = result as Record<string, unknown>;
      return this.json({ ...rest, roomId: this.ctx.id.toString() }, status);
    }
    return this.json({ error: result.code }, 200);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Set by the Worker from `SESSION.resolve` only; it strips every client-supplied `x-room-*`.
    const sub = request.headers.get("x-room-sub") ?? "";
    const sref = request.headers.get("x-room-sref") ?? undefined;
    // Defence in depth: the Worker already gates these, the object must not rely on that.
    if (url.pathname.startsWith("/debug") && this.env.ENVIRONMENT !== "test") {
      return this.json({ error: "NOT_FOUND" }, 404);
    }
    if (url.pathname === "/arena-create")
      return this.ctx.blockConcurrencyWhile(() => this.arena.create(request));
    const arena = this.arena.exists();
    if (url.pathname === "/arena-join" || url.pathname === "/arena-viewer") {
      if (!arena) return this.json({ error: "CODE_INVALID" }, 400);
      return this.ctx.blockConcurrencyWhile(() =>
        this.arena.join(request, url.pathname === "/arena-viewer"),
      );
    }
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const arenaPath = url.pathname.startsWith(ARENA_API + "/");
      if (arena !== arenaPath) {
        // A failed HTTP upgrade is an opaque 1006 to browsers and triggers endless retries.
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1], ["rejected"]);
        tryClose(pair[1], 1003, "unsupported");
        return new Response(null, {
          status: 101,
          webSocket: pair[0],
          headers: { "Sec-WebSocket-Protocol": arenaPath ? ARENA_PROTOCOL : SUBPROTOCOL },
        });
      }
      if (arena) return this.ctx.blockConcurrencyWhile(() => this.arena.upgrade(request));
    }
    if (
      (arena &&
        !["/arena-operators", "/arena-devices", "/erase", "/debug"].includes(url.pathname)) ||
      (!arena && ["/arena-operators", "/arena-devices"].includes(url.pathname))
    ) {
      return this.json({ error: "FORBIDDEN" });
    }
    switch (url.pathname) {
      case "/create": {
        const created = this.core.createRoom(
          await request.text(),
          sub,
          sref,
          request.headers.get("x-device-token") ?? undefined,
        );
        if (created.ok) {
          const { alarmAt, replay, ...rest } = created;
          // A retry of the same create (same owner token) answers the existing room untouched.
          if (!replay) await this.ctx.storage.setAlarm(alarmAt);
          return this.result({ ...rest }, replay ? 200 : 201);
        }
        return this.json({ error: created.code });
      }
      case "/redeem-viewer": {
        const { code } = (await request.json()) as { code: string };
        return this.result(this.core.redeemViewer(code));
      }
      case "/redeem-privileged": {
        const { code } = (await request.json()) as { code: string };
        return this.result(this.core.redeemPrivileged(code, sub, sref));
      }
      case "/arena-operators":
      case "/operators": {
        // Same account, nothing revoked: no sockets to close, no seat change.
        return this.result(this.core.addOperatorDevice(sub, sref));
      }
      case "/arena-devices":
      case "/devices": {
        const recovered = this.core.createOwnerDevice(sub, sref);
        if (recovered.ok) {
          // The lost or stolen owner devices lose their sockets at once.
          for (const deviceId of recovered.revoked) {
            for (const ws of this.sockets(`dev:${deviceId}`))
              tryClose(ws, CLOSE.revoked, "revoked");
          }
          await this.registry(
            recovered.revokedCodes.map((code) => ({ op: "revoke" as const, code })),
          );
          if (recovered.operatorChanged) {
            const frame = this.core.operatorFrame();
            for (const ws of this.sockets("role:priv")) trySend(ws, frame);
          }
        }
        return this.result(recovered);
      }
      case "/pair-viewer": {
        const { tokenHash } = (await request.json()) as { tokenHash: string };
        return this.result(
          this.core.pairViewer(request.headers.get("x-device-token") ?? "", sub, tokenHash),
        );
      }
      case "/media-auth":
        return this.mediaAuth(await request.json());
      case "/erase":
        return arena ? this.ctx.blockConcurrencyWhile(() => this.erase()) : this.erase();
      case "/discard": {
        const { deviceId } = (await request.json()) as { deviceId: string };
        this.core.discardDevice(deviceId);
        return this.json({ ok: true });
      }
      case "/debug": {
        // Reached only through the Worker's ENVIRONMENT=test route.
        const tables = this.ctx.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'",
          )
          .toArray()[0]?.n;
        return this.json({
          tables: tables ?? 0,
          alarm: await this.ctx.storage.getAlarm(),
          sockets: this.ctx.getWebSockets().length,
          bootId: this.bootId,
        });
      }
      case "/debug-expire":
        // Test hook (ENVIRONMENT=test only): fire the alarm soon instead of waiting 10 minutes.
        await this.ctx.storage.setAlarm(Date.now() + 50);
        return this.json({ ok: true });
      case "/debug-probe-deleteall": {
        // Test hook: does deleteAll() alone remove a pending alarm? (never calls deleteAlarm)
        await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
        await this.ctx.storage.deleteAll();
        this.cached = null;
        return this.json({ alarmAfterDeleteAll: await this.ctx.storage.getAlarm() });
      }
      default:
        return this.upgrade(request);
    }
  }

  // ---- WebSocket ---------------------------------------------------------------------------

  private upgrade(request: Request): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return this.json({ error: "BAD_MESSAGE" }, 400);
    }
    // An empty (never created, or deleted) object answers 404 without writing anything.
    if (!this.core.isLive()) return this.json({ error: "ROOM_CLOSED" }, 404);
    const offered = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((p) => p.trim());
    if (!offered.includes(SUBPROTOCOL)) return this.json({ error: "UNSUPPORTED_PROTOCOL" }, 426);
    const token = offered.find((p) => p.startsWith(TOKEN_PREFIX))?.slice(TOKEN_PREFIX.length) ?? "";
    const device = TOKEN_PATTERN.test(token) ? this.core.authenticate(token) : null;

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const headers = { "Sec-WebSocket-Protocol": SUBPROTOCOL };
    if (!device) {
      this.ctx.acceptWebSocket(server, ["rejected"]);
      server.close(CLOSE.revoked, "revoked");
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    // A privileged device is the credential, but the cookie principal is the authority: it must be
    // presented by the Worker (exact Origin) for the same account, and binds the device to its
    // session (rebind after a sign-in; an owner also needs a recent Auth login).
    if (
      device.role !== "viewer" &&
      !isSynthetic(this.env) &&
      !this.principalBinds(request, device.deviceId)
    ) {
      this.ctx.acceptWebSocket(server, ["rejected"]);
      // The Worker could not ask the library: retryable, not "sign in again".
      const down = request.headers.get("x-room-auth") === "unavailable";
      server.close(down ? CLOSE.unavailable : CLOSE.sessionRequired, down ? "retry" : "session");
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    if (this.ctx.getWebSockets(`dev:${device.deviceId}`).length >= MAX_SOCKETS_PER_DEVICE) {
      this.ctx.acceptWebSocket(server, ["rejected"]);
      server.close(CLOSE.policy, "too many sockets");
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    this.ctx.acceptWebSocket(server, [
      device.role === "viewer" ? "role:viewer" : "role:priv",
      `dev:${device.deviceId}`,
    ]);
    const attachment: Attachment = {
      deviceId: device.deviceId,
      role: device.role,
      lastSeen: Date.now(),
    };
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  private principalBinds(request: Request, deviceId: string): boolean {
    const sub = request.headers.get("x-room-sub") ?? "";
    const sref = request.headers.get("x-room-sref") ?? "";
    const authTime = Number(request.headers.get("x-room-auth-time"));
    return (
      sub !== "" &&
      sref !== "" &&
      Number.isFinite(authTime) &&
      this.core.rebind(
        deviceId,
        { sub, sref, authTime },
        Math.floor(Date.now() / 1000),
        FRESH_AUTH_SECONDS,
      )
    );
  }

  // ---- room media ---------------------------------------------------------------------------

  /** Per-device media GETs in the current minute. In memory: a reset on hibernation is accepted. */
  private readonly mediaBudgets = new Map<string, Budget>();

  /**
   * `/media-auth {token, name}`: may this device read this image NOW? The decision is the core's
   * projection rule; this adds the device (token), the session of a privileged device (cached
   * `checked_at` <= 60 s, else one `check`) and the per-device rate. The answer carries the owner's
   * sub for the Worker's `readMedia`; the Worker never decides which name is allowed.
   */
  private async mediaAuth(input: unknown): Promise<Response> {
    const { token, name } = (input ?? {}) as { token?: unknown; name?: unknown };
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token) || typeof name !== "string") {
      return this.json({ error: "FORBIDDEN" });
    }
    const device = this.core.authenticate(token);
    if (!device) return this.json({ error: this.core.isLive() ? "FORBIDDEN" : "ROOM_CLOSED" });
    const { budget, over } = spend(this.mediaBudgets.get(device.deviceId), Date.now(), {
      frames: LIMITS.mediaPerDevicePerMin,
      windowMs: 60_000,
    });
    this.mediaBudgets.set(device.deviceId, budget);
    if (over) return this.json({ error: "RATE_LIMITED" });
    const row = device.role === "viewer" ? null : this.core.bound(device.deviceId);
    if (device.role !== "viewer" && !isSynthetic(this.env)) {
      if (!row) return this.json({ error: "FORBIDDEN" });
      if (Date.now() - row.checkedAt > CHECK_TTL_MS) {
        const bound: Bound = { deviceId: device.deviceId, ...row };
        let verdict: Verdict | undefined;
        try {
          verdict = (await this.verdicts([bound])).get(bound.sref);
        } catch {
          verdict = "unverified";
        }
        if (verdict === "unverified") {
          // A library/Auth blip keeps an image visible for the grace window, like a state frame; it
          // does NOT renew `checked_at`, so the grace cannot be extended by asking again.
          if (!withinOutageGrace(row.checkedAt, Date.now()))
            return this.json({ error: "INTERNAL" });
        } else if (verdict !== "live") {
          await this.endSession(bound, verdict ?? "ended");
          return this.json({ error: "FORBIDDEN" });
        } else this.core.markChecked([bound.sref]);
      }
    }
    // Synchronous from here: the core re-validates the device and reads the CURRENT revision.
    const access = this.core.mediaAccess(device.deviceId, name);
    return access.ok ? this.json({ ownerSub: access.ownerSub }) : this.json({ error: access.code });
  }

  /** Room end: drop the pins best effort (their `until` is the backstop). `false` = the RPC failed. */
  private async unpinMedia(): Promise<boolean> {
    const session = this.env.SESSION;
    if (!session || this.arena.exists()) return true;
    try {
      if (!this.core.hasMedia()) return true;
      await session.unpinMedia(this.ctx.id.toString());
      return true;
    } catch {
      metric("unpin_failed");
      return false;
    }
  }

  /**
   * Account removal (O3), called by the lifecycle sweep only. Immediate and idempotent: the room is
   * closed (every command and redeem refused, codes revoked) and all sockets end first; then the
   * pins go best effort and the Registry routes and the whole Durable Object state (quiz, notes,
   * devices) are deleted ALWAYS. A failed unpin is reported (`unpinFailed`) but never keeps the
   * private data: the library's `deletePins(sub)` on an erase and the pin `until` cover the pins.
   */
  private async erase(): Promise<Response> {
    if (!this.core.isLive()) return this.json({ ok: true });
    this.core.markClosed();
    const frame = this.core.closedFrame("closed");
    for (const ws of this.ctx.getWebSockets()) {
      trySend(ws, frame);
      tryClose(ws, CLOSE.closed, "closed");
    }
    const unpinned = await this.unpinMedia();
    await this.destroy(true);
    return this.json(unpinned ? { ok: true } : { ok: true, unpinFailed: true });
  }

  // ---- session liveness ----------------------------------------------------------------------

  /**
   * One `check` per call (<= 8 srefs, there are at most 4 privileged devices). A live session of
   * ANOTHER account is not the device's session. Synthetic mode (dev/test) has no sessions.
   * Throws when the library is unreachable: callers decide fail-closed (commands) or grace (fan-out).
   */
  private async verdicts(devices: Bound[]): Promise<Map<string, Verdict>> {
    const out = new Map<string, Verdict>();
    if (isSynthetic(this.env)) {
      for (const d of devices) out.set(d.sref, "live");
      return out;
    }
    const session = this.env.SESSION;
    if (!session) throw new Error("no SESSION binding");
    const states = await session.check([...new Set(devices.map((d) => d.sref))]);
    for (const d of devices) {
      const state = states[d.sref];
      out.set(
        d.sref,
        state === undefined
          ? "ended"
          : state.state === "live"
            ? state.sub === d.sub
              ? state.unverified
                ? "unverified"
                : "live"
              : "ended"
            : state.state,
      );
    }
    return out;
  }

  /** Acts on a session that is not live: close its sockets, or end/revoke on an erased account. */
  private async endSession(bound: Bound, verdict: Dead): Promise<void> {
    if (verdict === "gone") {
      if (bound.sub === this.core.ownerSub()) {
        await this.destroy();
        return;
      }
      // A co-host of another account: its device goes, the room stays.
      this.core.revokeDevice(bound.deviceId);
      for (const ws of this.sockets(`dev:${bound.deviceId}`))
        tryClose(ws, CLOSE.revoked, "revoked");
      return;
    }
    // ended / preview: the row stays (a sign-in rebinds it); every socket on that session closes.
    for (const ws of this.sockets("role:priv")) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att && this.core.bound(att.deviceId)?.sref === bound.sref) {
        tryClose(ws, CLOSE.sessionRequired, "session");
      }
    }
  }

  /**
   * Before a privileged frame runs. A command re-proves the session (uncached, so a signed-out
   * session cannot issue one more); a `resume` accepts a check younger than 60 s. Returns false
   * when the frame must not reach the core. Never sits between the core's read and write.
   */
  private async admit(
    ws: WebSocket,
    deviceId: string,
    message: string,
    arena = false,
  ): Promise<boolean> {
    const info = peek(message);
    if (info?.t === "ping") return true;
    const row = this.core.bound(deviceId);
    if (!row) return !arena; // revoked or unknown: the core closes it
    if (!arena && !wellFormed(message)) return true; // junk: the core refuses it, the library never hears of it
    const bound: Bound = { deviceId, ...row };
    const command = arena || (info !== null && COMMAND_FRAMES.has(info.t));
    if (!command && Date.now() - bound.checkedAt <= CHECK_TTL_MS) return true;
    let verdict: Verdict | undefined;
    try {
      verdict = (await this.verdicts([bound])).get(bound.sref);
    } catch {
      verdict = "unverified";
    }
    if (verdict === "unverified") {
      // O2: a previously authorized device continues within the grace (the core still re-validates
      // the device synchronously). Past it the command PAUSES: a retryable nack, the socket stays,
      // and the next command re-checks, so it recovers by itself when the library returns.
      if (withinOutageGrace(bound.checkedAt, Date.now())) return true;
      if (command && info) {
        trySend(ws, this.core.refuse(info.id, "INTERNAL"));
        return false;
      }
      tryClose(ws, CLOSE.unavailable, "retry");
      return false;
    }
    if (verdict === "live") {
      this.core.markChecked([bound.sref]);
      return true;
    }
    await this.endSession(bound, verdict ?? "ended");
    return false;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    // Never default a role: a missing attachment ends the socket.
    if (!attachment || typeof attachment.deviceId !== "string") {
      ws.close(CLOSE.policy, "no attachment");
      return;
    }
    if (typeof message !== "string") {
      ws.close(CLOSE.policy, "text frames only");
      return;
    }
    if ("arena" in attachment) {
      const now = Date.now();
      return this.ctx.blockConcurrencyWhile(() => this.arena.message(ws, message, now));
    }
    // A cheap frame budget per socket stops a reconnect-spam loop (viewers) and a junk flood that
    // would otherwise cost one library `check` per frame (privileged).
    const { budget, over } = spend(
      attachment.b,
      Date.now(),
      attachment.role === "viewer" ? VIEWER_BUDGET : PRIV_BUDGET,
    );
    if (over) {
      tryClose(ws, CLOSE.policy, "rate");
      return;
    }
    ws.serializeAttachment({ ...attachment, b: budget });
    if (attachment.role !== "viewer" && !(await this.admit(ws, attachment.deviceId, message))) {
      return;
    }
    let outcome: Outcome;
    try {
      outcome = this.core.handleFrame(attachment.deviceId, message);
    } catch (error) {
      this.fail(ws, error);
      return;
    }
    if (outcome.registry?.some((op) => op.op !== "closeRoom")) {
      const registered = await this.registry(outcome.registry);
      if (!registered && outcome.mint) {
        // The code is unroutable: roll the mint back and answer with a nack, never an ack,
        // and never show the code to anyone.
        const nack = this.core.failMint(attachment.deviceId, outcome.mint.id, outcome.mint.code);
        outcome = { reply: [nack] };
      }
    }
    await this.apply(ws, outcome);
    // Presence changes once per socket (its first resume): repeat resumes never rebuild host state.
    if (firstResume(attachment, message)) {
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), seen: true });
      await this.pushPriv();
    }
    if (outcome.alarmAt !== undefined) await this.ctx.storage.setAlarm(outcome.alarmAt);
    if (outcome.registry?.some((op) => op.op === "closeRoom")) {
      await this.registry(outcome.registry.filter((op) => op.op === "closeRoom"));
      await this.unpinMedia();
    }
  }

  webSocketClose(ws: WebSocket, code: number): void {
    // Echo the close so the runtime releases the socket (1005/1006 are not valid to send).
    ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    if (ws.deserializeAttachment() !== null && !this.arena.exists())
      this.pushPriv().catch(() => metric("push_priv_failed"));
  }

  /** Fresh privileged state (device presence) to every host socket; per-socket guarded. */
  private async pushPriv(): Promise<void> {
    if (!this.core.isLive()) return;
    const sends: PrivSend[] = [];
    for (const ws of this.sockets("role:priv")) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att) continue;
      try {
        sends.push({ ws, deviceId: att.deviceId, frame: this.core.privState(att.deviceId) });
      } catch (error) {
        this.fail(ws, error);
      }
    }
    await this.sendPriv(sends);
  }

  /**
   * Private frames are built synchronously at the committed revision, THEN this awaits one batch
   * `check` for the recipients whose session was not proven alive in the last 60 s, then sends. A
   * session that is not live gets no frame and its sockets close with 4401. A failed `check` keeps
   * sending to a device checked within 5 minutes (a library blip must not blank the screen). A
   * later command may commit while this awaits: clients drop a frame whose revision is not newer.
   */
  private async sendPriv(sends: PrivSend[]): Promise<void> {
    if (sends.length === 0) return;
    const now = Date.now();
    const bounds = sends.flatMap((s) => {
      const b = this.core.bound(s.deviceId);
      return b ? [{ deviceId: s.deviceId, ...b }] : [];
    });
    const stale = bounds.filter((b) => now - b.checkedAt > CHECK_TTL_MS);
    let verdicts = new Map<string, Verdict>();
    let failed = false;
    if (stale.length > 0) {
      try {
        verdicts = await this.verdicts(stale);
      } catch {
        failed = true;
      }
    }
    const dead = new Map<string, Bound & { verdict: Dead }>();
    const paused = new Set<string>();
    for (const b of stale) {
      const v = failed ? "unverified" : (verdicts.get(b.sref) ?? "ended");
      if (v === "live") this.core.markChecked([b.sref]);
      else if (v !== "unverified") dead.set(b.sref, { ...b, verdict: v });
      else if (!withinOutageGrace(b.checkedAt, now)) paused.add(b.sref);
    }
    for (const b of dead.values()) {
      await this.endSession(b, b.verdict);
      if (!this.core.isLive()) return;
    }
    // Grace over without a verdict: retryable close (the client reconnects with backoff), not 4401.
    for (const ws of this.sockets("role:priv")) {
      const att = ws.deserializeAttachment() as Attachment | null;
      const sref = att ? this.core.bound(att.deviceId)?.sref : undefined;
      if (sref !== undefined && paused.has(sref)) tryClose(ws, CLOSE.unavailable, "retry");
    }
    for (const s of sends) {
      const sref = this.core.bound(s.deviceId)?.sref;
      if (sref !== undefined && (dead.has(sref) || paused.has(sref))) continue;
      if (!this.core.isActive(s.deviceId)) continue; // revoked while this awaited
      trySend(s.ws, s.frame);
    }
  }

  webSocketError(ws: WebSocket): void {
    ws.close(CLOSE.outbound, "error");
  }

  private fail(ws: WebSocket, error: unknown): void {
    // Log the class only: error text could echo quiz content.
    // oxlint-disable-next-line no-console -- outbound validation failures must be visible in logs
    console.error(
      `room: ${error instanceof OutboundError ? "outbound validation failed" : "internal error"}`,
    );
    tryClose(ws, CLOSE.outbound, "internal");
  }

  private sockets(tag: string): WebSocket[] {
    return this.ctx.getWebSockets(tag);
  }

  private async apply(sender: WebSocket, outcome: Outcome): Promise<void> {
    // Every send and close is per-socket guarded: the tag lists include sockets that were
    // already closed (rejected, kicked, policy), and one of them must not abort the fan-out.
    const sends: PrivSend[] = [];
    try {
      for (const frame of outcome.reply) trySend(sender, frame);
      for (const kick of outcome.kick ?? []) {
        for (const ws of this.sockets(`dev:${kick.deviceId}`)) tryClose(ws, kick.code, "revoked");
      }
      if (outcome.operator) {
        const frame = this.core.operatorFrame();
        for (const ws of this.sockets("role:priv")) trySend(ws, frame);
      }
      if (outcome.broadcast === "game") {
        const viewers = this.sockets("role:viewer");
        if (viewers.length > 0) {
          const text = this.core.viewerState();
          for (const ws of viewers) trySend(ws, text);
        }
      }
      if (outcome.broadcast) {
        for (const ws of this.sockets("role:priv")) {
          const att = ws.deserializeAttachment() as Attachment | null;
          if (att)
            sends.push({ ws, deviceId: att.deviceId, frame: this.core.privState(att.deviceId) });
        }
      }
      if (outcome.closeAll) {
        metric("room_closed");
        const frame = this.core.closedFrame("closed");
        for (const ws of this.ctx.getWebSockets()) {
          trySend(ws, frame);
          tryClose(ws, CLOSE.closed, "closed");
        }
      }
      if (outcome.close) tryClose(sender, outcome.close.code, outcome.close.reason);
    } catch (error) {
      // Only core failures reach here (outbound validation): drop viewers so they resync.
      this.fail(sender, error);
      for (const ws of this.sockets("role:viewer")) tryClose(ws, CLOSE.outbound, "internal");
    }
    await this.sendPriv(sends);
  }

  /** Registry bookkeeping runs after the commit; a failure revokes the unroutable code. */
  private async registry(ops: RegistryOp[]): Promise<boolean> {
    const stub = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("registry-v1") as never);
    const roomId = this.ctx.id.toString();
    let allRegistered = true;
    for (const op of ops) {
      const [m, a] =
        op.op === "register"
          ? ["register", [op.code, op.kind, roomId, op.expiresAt]]
          : op.op === "revoke"
            ? ["revoke", [op.code]]
            : ["closeRoom", [roomId]];
      try {
        const response = await stub.fetch("https://registry.internal/rpc", {
          method: "POST",
          body: JSON.stringify({ m, a }),
        });
        if (op.op === "register" && (await response.json()) !== true) {
          allRegistered = false;
        }
      } catch {
        if (op.op === "register") allRegistered = false;
      }
    }
    return allRegistered;
  }

  async alarm(): Promise<void> {
    if (!this.core.isLive()) return;
    if (this.arena.exists()) return this.ctx.blockConcurrencyWhile(() => this.arena.alarm());
    const decision = this.core.onAlarm();
    if (decision.action === "reschedule") {
      await this.ctx.storage.setAlarm(decision.at);
      return;
    }
    if (decision.action === "none") return;
    await this.destroy();
  }

  /** Expiry, and the end of a room whose owner account was erased (no close delay). */
  private async destroy(unpinned = false): Promise<void> {
    metric("room_expired", { sockets: this.ctx.getWebSockets().length });
    if (!unpinned) await this.unpinMedia(); // before expireRoom wipes the quiz that tells whether there is anything to unpin
    await expireRoom({
      markClosed: () => this.core.markClosed(),
      closedFrame: (reason) => this.core.closedFrame(reason),
      sockets: () => this.ctx.getWebSockets(),
      closeRoomInRegistry: async () => {
        await this.registry([{ op: "closeRoom" }]);
      },
      // The alarm is removed explicitly, whether or not deleteAll also clears it (checked in e2e).
      deleteAlarm: () => this.ctx.storage.deleteAlarm(),
      deleteAll: () => this.ctx.storage.deleteAll(),
    });
    this.cached = null;
    delete this.arenaRoom;
  }
}

export const ROOM_LIMITS = LIMITS;
