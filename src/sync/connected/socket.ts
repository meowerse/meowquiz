import {
  CLOSE_REVOKED,
  CLOSE_CLOSED,
  CLOSE_ROLE_CHANGED,
  CLOSE_SESSION,
  SUBPROTOCOL,
} from "./protocol-const";

/** `live`: frames are arriving. `stale`: connection lost, last state still shown. `ended`: no reconnect. */
export type LinkState = "connecting" | "live" | "stale" | "ended";
export type EndReason = "revoked" | "closed" | "unsupported" | "signin";

export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number }) => void): void;
}

export interface Timers {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface LinkOptions {
  url: string;
  token: string;
  role: "viewer" | "priv";
  /** Builds the first frame of every (re)connection. */
  hello(): unknown;
  onFrame(frame: unknown): void;
  onState(state: LinkState, reason?: EndReason): void;
  open?(url: string, protocols: string[]): SocketLike;
  timers?: Timers;
  /** 0..1, injected so tests are deterministic. */
  random?: () => number;
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
/** A viewer sends no app-level traffic except this raw frame, which the runtime answers itself. */
const HEARTBEAT_MS = 20_000;
const PING_MS = 15_000;

const realTimers: Timers = {
  now: () => Date.now(),
  set: (fn, ms) => globalThis.setTimeout(fn, ms),
  clear: (handle) => globalThis.clearTimeout(handle as number),
};

/**
 * One reconnecting room socket. It never decides game state: it only delivers frames, reports
 * whether they are still arriving, and reconnects (1/2/4/8/15 s +-20 %). If nothing arrives for
 * two heartbeat periods the link is declared stale and torn down, so a half-open TV connection is
 * shown as "reconnecting" instead of pretending to be live.
 */
export class RoomLink {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private timer: unknown = null;
  private beat: unknown = null;
  private lastSeen = 0;
  private ready = false;
  private stopped = false;
  private readonly timers: Timers;
  private readonly options: LinkOptions;

  constructor(options: LinkOptions) {
    this.options = options;
    this.timers = options.timers ?? realTimers;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  /** Reconnect now (network came back, tab visible again). */
  nudge(): void {
    if (this.stopped || this.socket) return;
    this.clearTimer();
    this.connect();
  }

  send(frame: unknown): boolean {
    if (!this.socket || !this.ready) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.clearBeat();
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "bye");
  }

  private connect(): void {
    this.options.onState(this.attempt === 0 && this.lastSeen === 0 ? "connecting" : "stale");
    const open =
      this.options.open ??
      ((url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike);
    const socket = open(this.options.url, [SUBPROTOCOL, `tok.${this.options.token}`]);
    this.socket = socket;
    this.ready = false;
    socket.addEventListener("open", () => {
      if (socket !== this.socket) return;
      this.ready = true;
      this.lastSeen = this.timers.now();
      socket.send(JSON.stringify(this.options.hello()));
      this.beat = this.timers.set(() => this.heartbeat(socket), this.period());
    });
    socket.addEventListener("message", (event) => {
      if (socket !== this.socket) return;
      this.lastSeen = this.timers.now();
      if (event.data === "hb" || typeof event.data !== "string") return;
      let frame: unknown;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      this.attempt = 0;
      this.options.onState("live");
      this.options.onFrame(frame);
    });
    socket.addEventListener("close", (event) => this.closed(socket, event.code));
  }

  private period(): number {
    return this.options.role === "viewer" ? HEARTBEAT_MS : PING_MS;
  }

  private heartbeat(socket: SocketLike): void {
    if (socket !== this.socket) return;
    if (this.timers.now() - this.lastSeen > this.period() * 2 + 1000) {
      // Half-open: tear it down, the close handler schedules the reconnect.
      socket.close(4000, "stale");
      this.closed(socket, 4000);
      return;
    }
    if (this.options.role === "viewer") socket.send("hb");
    else socket.send(JSON.stringify({ t: "ping", clientNow: this.timers.now() }));
    this.beat = this.timers.set(() => this.heartbeat(socket), this.period());
  }

  private closed(socket: SocketLike, code: number): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.clearBeat();
    if (this.stopped) return;
    if (code === CLOSE_REVOKED) return this.end("revoked");
    if (code === CLOSE_SESSION) return this.end("signin");
    if (code === CLOSE_CLOSED) return this.end("closed");
    if (code === 1002 || code === 1003) return this.end("unsupported");
    this.options.onState("stale");
    if (code === CLOSE_ROLE_CHANGED) return this.connect();
    const base = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)] ?? 15000;
    this.attempt += 1;
    const jitter = 1 + ((this.options.random ?? Math.random)() * 0.4 - 0.2);
    this.timer = this.timers.set(() => this.connect(), Math.round(base * jitter));
  }

  private end(reason: EndReason): void {
    this.stopped = true;
    this.options.onState("ended", reason);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private clearBeat(): void {
    if (this.beat !== null) this.timers.clear(this.beat);
    this.beat = null;
  }
}
