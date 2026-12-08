import type { Env } from "./env";
import { CLOSE, LIMITS, SUBPROTOCOL, TOKEN_PREFIX } from "./protocol";
import {
  OutboundError,
  RoomCore,
  type Outcome,
  type Presence,
  type RegistryOp,
  type Result,
} from "./room-core";
import { TOKEN_PATTERN } from "./util";

/** Socket attachment: small (well under 512 B) and re-validated on every frame. */
interface Attachment {
  deviceId: string;
  role: "owner" | "co_host" | "viewer";
  lastSeen: number;
}

const MAX_SOCKETS_PER_DEVICE = 3;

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
    if (result.ok) {
      const { ok: _ok, ...rest } = result;
      return this.json({ ...rest, roomId: this.ctx.id.toString() }, status);
    }
    return this.json({ error: result.code }, 200);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sub = request.headers.get("x-room-sub") ?? "";
    switch (url.pathname) {
      case "/create": {
        const created = this.core.createRoom(await request.text(), sub);
        if (created.ok) {
          await this.ctx.storage.setAlarm(created.alarmAt);
          const { alarmAt: _alarmAt, ...rest } = created;
          return this.result({ ...rest }, 201);
        }
        return this.json({ error: created.code });
      }
      case "/redeem-viewer": {
        const { code } = (await request.json()) as { code: string };
        return this.result(this.core.redeemViewer(code));
      }
      case "/redeem-privileged": {
        const { code } = (await request.json()) as { code: string };
        return this.result(this.core.redeemPrivileged(code, sub));
      }
      case "/devices":
        return this.result(this.core.createOwnerDevice(sub));
      case "/pair-viewer":
        return this.result(this.core.pairViewer(request.headers.get("x-device-token") ?? "", sub));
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
    let outcome: Outcome;
    try {
      outcome = this.core.handleFrame(attachment.deviceId, message);
    } catch (error) {
      this.fail(ws, error);
      return;
    }
    if (outcome.registry?.some((op) => op.op !== "closeRoom"))
      await this.registry(outcome.registry);
    this.apply(ws, outcome);
    if (outcome.alarmAt !== undefined) await this.ctx.storage.setAlarm(outcome.alarmAt);
    if (outcome.registry?.some((op) => op.op === "closeRoom")) {
      await this.registry(outcome.registry.filter((op) => op.op === "closeRoom"));
    }
  }

  webSocketClose(ws: WebSocket, code: number): void {
    // Echo the close so the runtime releases the socket (1005/1006 are not valid to send).
    ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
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
    ws.close(CLOSE.outbound, "internal");
  }

  private sockets(tag: string): WebSocket[] {
    return this.ctx.getWebSockets(tag);
  }

  private apply(sender: WebSocket, outcome: Outcome): void {
    try {
      for (const frame of outcome.reply) sender.send(frame);
      for (const kick of outcome.kick ?? []) {
        for (const ws of this.sockets(`dev:${kick.deviceId}`)) ws.close(kick.code, "revoked");
      }
      if (outcome.operator) {
        const frame = this.core.operatorFrame();
        for (const ws of this.sockets("role:priv")) ws.send(frame);
      }
      if (outcome.broadcast === "game") {
        const viewers = this.sockets("role:viewer");
        if (viewers.length > 0) {
          const text = this.core.viewerState();
          for (const ws of viewers) ws.send(text);
        }
      }
      if (outcome.broadcast) {
        for (const ws of this.sockets("role:priv")) {
          const att = ws.deserializeAttachment() as Attachment | null;
          if (att) ws.send(this.core.privState(att.deviceId));
        }
      }
      if (outcome.closeAll) {
        const frame = this.core.closedFrame("closed");
        for (const ws of this.ctx.getWebSockets()) {
          ws.send(frame);
          ws.close(CLOSE.closed, "closed");
        }
      }
      if (outcome.close) sender.close(outcome.close.code, outcome.close.reason);
    } catch (error) {
      this.fail(sender, error);
      // A failed viewer frame must not leave other viewers on stale data: drop them to resync.
      for (const ws of this.sockets("role:viewer")) ws.close(CLOSE.outbound, "internal");
    }
  }

  /** Registry bookkeeping runs after the commit; a failure revokes the unroutable code. */
  private async registry(ops: RegistryOp[]): Promise<void> {
    const stub = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("registry-v1") as never);
    const roomId = this.ctx.id.toString();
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
        if (op.op === "register" && (await response.json()) !== true) this.core.revokeCode(op.code);
      } catch {
        if (op.op === "register") this.core.revokeCode(op.code);
      }
    }
  }

  async alarm(): Promise<void> {
    if (!this.core.isLive()) return;
    const decision = this.core.onAlarm();
    if (decision.action === "reschedule") {
      await this.ctx.storage.setAlarm(decision.at);
      return;
    }
    if (decision.action === "none") return;
    const frame = this.core.closedFrame("expired");
    for (const ws of this.ctx.getWebSockets()) {
      ws.send(frame);
      ws.close(CLOSE.closed, "expired");
    }
    await this.registry([{ op: "closeRoom" }]);
    // The alarm is removed explicitly, whether or not deleteAll also clears it (checked in e2e).
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.cached = null;
  }
}

export const ROOM_LIMITS = LIMITS;
