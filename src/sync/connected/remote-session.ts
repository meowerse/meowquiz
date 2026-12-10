import type { QuizWire } from "../../contracts/quiz";
import type { SessionView } from "../../contracts/session";
import type { GameCommand } from "../../core/commands";
import type { AdminAction, Priv } from "../../../rooms/protocol";
import { toSessionView } from "./frames";
import { RoomLink, type EndReason, type LinkOptions, type LinkState } from "./socket";

export type { Priv };

export interface RemoteSnapshot {
  link: LinkState;
  ended: EndReason | null;
  self: { deviceId: string; role: "owner" | "operator" | "co_host" | "viewer" } | null;
  epoch: number;
  rev: number;
  operatorId: string | null;
  view: SessionView | null;
  quiz: QuizWire | null;
  priv: Priv | null;
  /** An action is waiting for its ack: the UI disables controls (one in flight, no silent queue). */
  pending: boolean;
  /** Error code of the last refused action; cleared by the next action. Never carries server text. */
  lastError: string | null;
  /** Server clock at last frame, for the room expiry display. */
  serverNow: number;
  /** Capabilities the server announced; empty for a server that predates the field. */
  features: string[];
}

type Env = Pick<LinkOptions, "open" | "timers" | "random"> & {
  url: string;
  newId?: () => string;
  localNow?: () => number;
};

/**
 * The phone side: a privileged device that sends commands. The room is the only authority; this
 * class never runs a local engine. One action is in flight at a time. After a reconnect the SAME
 * frame (same id, rev, epoch) is resent, so a lost ack replays instead of double-applying; after
 * any nack it takes a fresh snapshot and the user decides again (never a silent merge).
 */
export class RemoteSession {
  private snap: RemoteSnapshot = {
    link: "connecting",
    ended: null,
    self: null,
    epoch: 0,
    rev: 0,
    operatorId: null,
    view: null,
    quiz: null,
    priv: null,
    pending: false,
    lastError: null,
    serverNow: 0,
    features: [],
  };
  private quizRev: string | undefined;
  private inflight: { id: string; frame: Record<string, unknown> } | null = null;
  private readonly link: RoomLink;
  private readonly listeners = new Set<() => void>();
  private readonly newId: () => string;
  private readonly localNow: () => number;

  constructor(token: string, env: Env) {
    this.newId = env.newId ?? (() => crypto.randomUUID());
    this.localNow = env.localNow ?? Date.now;
    this.link = new RoomLink({
      url: env.url,
      token,
      role: "priv",
      hello: () => ({ t: "resume", rev: 0, ...(this.quizRev ? { quizRev: this.quizRev } : {}) }),
      onFrame: (frame) => this.frame(frame),
      onState: (link, ended) => this.set({ link, ended: ended ?? this.snap.ended }),
      ...(env.open ? { open: env.open } : {}),
      ...(env.timers ? { timers: env.timers } : {}),
      ...(env.random ? { random: env.random } : {}),
    });
  }

  start(): void {
    this.link.start();
  }

  stop(): void {
    this.link.stop();
  }

  nudge(): void {
    this.link.nudge();
  }

  get(): RemoteSnapshot {
    return this.snap;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- actions (each returns false when nothing was sent) ----------------------------------

  command(c: GameCommand): boolean {
    return this.act({ t: "cmd", rev: this.snap.rev, epoch: this.snap.epoch, c });
  }

  takeover(): boolean {
    return this.act({ t: "takeover", expectEpoch: this.snap.epoch });
  }

  release(): boolean {
    return this.act({ t: "release", epoch: this.snap.epoch });
  }

  admin(a: AdminAction): boolean {
    return this.act({ t: "admin", a });
  }

  private act(body: Record<string, unknown>): boolean {
    if (this.inflight || this.snap.link !== "live") return false;
    const frame = { ...body, id: this.newId() };
    this.inflight = { id: frame.id, frame };
    this.set({ pending: true, lastError: null });
    this.link.send(frame);
    return true;
  }

  // ---- frames --------------------------------------------------------------------------------

  private set(patch: Partial<RemoteSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const listener of this.listeners) listener();
  }

  private frame(frame: unknown): void {
    if (typeof frame !== "object" || frame === null) return;
    const f = frame as Record<string, unknown>;
    switch (f["t"]) {
      case "closed":
        this.link.stop();
        this.set({ link: "ended", ended: "closed" });
        return;
      case "snapshot": {
        if (f["quiz"] !== undefined) this.quiz(f["quiz"] as QuizWire, f["quizRev"]);
        const view = this.view(f);
        if (!view) return;
        const operator = (f["operator"] as { deviceId: string | null } | undefined) ?? {
          deviceId: null,
        };
        this.set({
          view,
          rev: f["rev"] as number,
          epoch: f["epoch"] as number,
          self: f["self"] as RemoteSnapshot["self"],
          operatorId: operator.deviceId,
          priv: f["priv"] as Priv,
          serverNow: f["serverNow"] as number,
          features: Array.isArray(f["features"]) ? (f["features"] as string[]) : [],
        });
        // Reconnected with an unacked action: resend it unchanged (idempotent on the server).
        if (this.inflight) this.link.send(this.inflight.frame);
        return;
      }
      case "state": {
        // shortcut: equal revisions are applied, so a presence frame that overtakes another at the SAME revision can show older presence until the next frame; add a sequence number if it matters.
        if ((f["rev"] as number) < this.snap.rev) return;
        const view = this.view(f);
        if (view) {
          this.set({
            view,
            rev: f["rev"] as number,
            priv: f["priv"] as Priv,
            serverNow: f["serverNow"] as number,
          });
        }
        return;
      }
      case "operator":
        this.set({ epoch: f["epoch"] as number, operatorId: f["deviceId"] as string | null });
        return;
      case "ack":
        if (this.inflight?.id === f["id"]) {
          this.inflight = null;
          this.set({ pending: false });
        }
        return;
      case "nack":
        if (this.inflight?.id === f["id"]) {
          this.inflight = null;
          this.set({ pending: false, lastError: String(f["code"]) });
          // Re-read the truth instead of guessing why we were refused.
          this.link.send({
            t: "resume",
            rev: 0,
            ...(this.quizRev ? { quizRev: this.quizRev } : {}),
          });
        }
        return;
      default:
    }
  }

  private quiz(quiz: QuizWire, rev: unknown): void {
    if (typeof rev === "string") this.quizRev = rev;
    this.set({ quiz });
  }

  private view(f: Record<string, unknown>): SessionView | null {
    return toSessionView(
      f["view"],
      f["rev"] as number,
      null,
      Number(f["serverNow"]),
      this.localNow(),
    );
  }
}
