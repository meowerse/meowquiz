import type { AudienceQuiz, SessionView } from "../../contracts/session";
import { toSessionView } from "./frames";
import { RoomLink, type EndReason, type LinkOptions, type LinkState } from "./socket";

export interface ViewerCredentials {
  roomId: string;
  token: string;
}

export interface ViewerSnapshot {
  link: LinkState;
  ended: EndReason | null;
  /** The last valid view, kept while the link is stale. `null` before the first snapshot. */
  view: SessionView | null;
}

const MAX_RESYNC = 3;

type Env = Pick<LinkOptions, "open" | "timers" | "random"> & {
  url: string;
  localNow?: () => number;
};

/**
 * The display's whole connection logic, free of React. It is a read-only replica: it sends only
 * `resume` (with the audience-quiz revision it already has) and raw heartbeats, and it renders
 * only frames that validate. Errors never carry text from the server into the UI.
 */
export class ViewerSession {
  private badFrames = 0;
  private snapshot: ViewerSnapshot = { link: "connecting", ended: null, view: null };
  private quiz: AudienceQuiz | null = null;
  private quizRev: string | undefined;
  private rev = 0;
  private readonly link: RoomLink;
  private readonly listeners = new Set<() => void>();
  private readonly localNow: () => number;

  constructor(creds: ViewerCredentials, env: Env) {
    this.localNow = env.localNow ?? Date.now;
    this.link = new RoomLink({
      url: env.url,
      token: creds.token,
      role: "viewer",
      hello: () => ({
        t: "resume",
        rev: this.rev,
        ...(this.quizRev ? { quizRev: this.quizRev } : {}),
      }),
      onFrame: (frame) => this.frame(frame),
      onState: (link, ended) => this.set({ link, ended: ended ?? this.snapshot.ended }),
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

  get(): ViewerSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<ViewerSnapshot>): void {
    const next = { ...this.snapshot, ...patch };
    if (
      next.link === this.snapshot.link &&
      next.ended === this.snapshot.ended &&
      !("view" in patch)
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private frame(frame: unknown): void {
    if (typeof frame !== "object" || frame === null) return;
    const f = frame as Record<string, unknown>;
    if (f["t"] === "closed") {
      this.link.stop();
      this.set({ link: "ended", ended: "closed" });
      return;
    }
    if ((f["t"] !== "snapshot" && f["t"] !== "state") || typeof f["rev"] !== "number") return;
    // A reordered older frame must never regress the screen; a snapshot always wins.
    // shortcut: equal revisions are applied, so a presence frame that overtakes another at the SAME revision can show older presence until the next frame; add a sequence number if it matters.
    if (f["t"] === "state" && f["rev"] < this.rev) return;
    if (f["t"] === "snapshot") {
      if (f["quiz"] !== undefined) this.quiz = f["quiz"] as AudienceQuiz;
      if (typeof f["quizRev"] === "string") this.quizRev = f["quizRev"];
    }
    const view = toSessionView(
      f["view"],
      f["rev"],
      this.quiz,
      Number(f["serverNow"]),
      this.localNow(),
    );
    // Invalid frame: keep what is on screen (never half-render), drop the link so it resyncs.
    if (!view) return this.resync();
    this.badFrames = 0;
    this.rev = f["rev"];
    this.set({ view });
  }

  private resync(): void {
    // Schema drift must not loop: after a few bad frames in a row keep the last good view and stop.
    if ((this.badFrames += 1) > MAX_RESYNC) return;
    this.link.send({ t: "resume", rev: 0 });
  }
}
