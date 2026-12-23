import type { Language } from "../i18n";
import { idleView, type SessionView, type VerdictInfo, type VideoCue } from "../contracts/session";
import {
  isSyncMessage,
  SYNC_CHANNEL,
  SYNC_PROTOCOL_VERSION,
  SYNC_STORAGE_KEY,
  type SyncMessage,
} from "../contracts/sync";
import { newSessionId } from "../core/ids";
import type { GameSession } from "../core/session";
import { createSessionView } from "./protocol";

const HEARTBEAT_MS = 3000;
const VIEWER_TIMEOUT_MS = 12_000;

/**
 * Authoritative host side. Every publish goes to BroadcastChannel and to a
 * localStorage snapshot, so a projector opened later (or in another webview)
 * recovers immediately even if it misses the live message. A lightweight
 * heartbeat lets viewers distinguish a live host from a crashed or competing
 * tab, and `bye` releases the projector on a normal close.
 */
export class HostLink {
  private readonly channel: BroadcastChannel | null;
  private readonly epoch = newSessionId();
  private sessionId = newSessionId();
  private seq = 0;
  private makeView: ((seq: number) => SessionView) | null = null;
  private last: SyncMessage | null = null;
  private heartbeat: ReturnType<typeof globalThis.setInterval> | null = null;
  private viewerSeenAt = 0;
  private viewerConnected = false;
  private onViewerChange: ((connected: boolean) => void) | null = null;
  private onVideo: ((slot: string, event: "blocked" | "failed" | "dismiss") => void) | null = null;

  /** The operator UI subscribes here to switch into split/cockpit mode. */
  setViewerListener(listener: ((connected: boolean) => void) | null): void {
    this.onViewerChange = listener;
    if (listener) listener(this.viewerConnected);
  }

  setVideoListener(listener: HostLink["onVideo"]): void {
    this.onVideo = listener;
  }

  constructor() {
    if (typeof BroadcastChannel === "undefined") {
      this.channel = null;
    } else {
      this.channel = new BroadcastChannel(SYNC_CHANNEL);
      this.channel.addEventListener("message", this.handleMessage);
    }
    this.heartbeat = globalThis.setInterval(() => this.emit(), HEARTBEAT_MS);
    globalThis.addEventListener("pagehide", this.handlePageHide);
    globalThis.document?.addEventListener("visibilitychange", this.handleVisibility);
  }

  private readonly handleMessage = (event: MessageEvent<unknown>): void => {
    if (!isSyncMessage(event.data)) return;
    const message = event.data;
    if (message.type === "hello") {
      // A stale-version viewer gets nothing; a `bye` would blank the current one.
      if (message.version === SYNC_PROTOCOL_VERSION && this.last)
        this.channel?.postMessage(this.last);
      return;
    }
    if (message.type === "viewer-video") {
      if (message.hostId === this.epoch) this.onVideo?.(message.slot, message.event);
      return;
    }
    if (message.type !== "viewer-ping" && message.type !== "viewer-bye") return;
    // Only a viewer latched to this host counts: other tabs' viewers, or an
    // unlatched one, must not flip this operator into the answer cockpit.
    if (message.hostId !== this.epoch) return;
    if (message.type === "viewer-bye") {
      this.viewerSeenAt = 0;
      this.setViewer(false);
      return;
    }
    this.viewerSeenAt = Date.now();
    this.setViewer(true);
  };

  private setViewer(connected: boolean): void {
    if (this.viewerConnected === connected) return;
    this.viewerConnected = connected;
    this.onViewerChange?.(connected);
  }

  private readonly handlePageHide = (): void => {
    this.channel?.postMessage({
      type: "bye",
      epoch: this.epoch,
      sessionId: this.sessionId,
    } satisfies SyncMessage);
    this.stop();
  };

  private readonly handleVisibility = (): void => {
    if (document.visibilityState === "visible") this.emit();
  };

  publish(
    session: GameSession | null,
    appearance: {
      themeMode: "dark" | "light";
      backgroundImage: string;
      backgroundDim: number;
      backgroundColor: string;
      accentColor: string;
      focusColor: string;
      panelOpacity: number;
      presenterScale: number;
      reducedMotion: boolean;
      language: Language;
    },
    verdict: VerdictInfo | null = null,
    /** Read on every publish, so heartbeats carry the live position for a late window. */
    video: { has: boolean; cue: () => VideoCue | null } | null = null,
  ): void {
    if (session && session.sessionId !== this.sessionId) {
      this.sessionId = session.sessionId;
      this.seq = 0;
    }
    this.makeView = session
      ? (seq) => ({
          ...createSessionView(
            session,
            seq,
            appearance.themeMode,
            appearance.backgroundImage,
            appearance.backgroundDim,
            appearance.reducedMotion,
            appearance.backgroundColor,
            appearance.accentColor,
            appearance.focusColor,
            verdict,
            appearance.panelOpacity,
            appearance.presenterScale,
            Date.now(),
            appearance.language,
          ),
          ...(video ? { hasVideo: video.has, video: video.cue() } : {}),
        })
      : (seq) => {
          const view = idleView(this.sessionId, seq, appearance.themeMode);
          return {
            ...view,
            backgroundImage: appearance.backgroundImage,
            backgroundDim: appearance.backgroundDim,
            backgroundColor: appearance.backgroundColor,
            accentColor: appearance.accentColor,
            focusColor: appearance.focusColor,
            panelOpacity: appearance.panelOpacity,
            presenterScale: appearance.presenterScale,
            reducedMotion: appearance.reducedMotion,
            language: appearance.language,
          };
        };
    this.emit();
  }

  private emit(): void {
    if (!this.makeView) return;
    if (this.viewerSeenAt > 0 && Date.now() - this.viewerSeenAt > VIEWER_TIMEOUT_MS) {
      this.viewerSeenAt = 0;
      this.setViewer(false);
    }
    this.seq += 1;
    const message: SyncMessage = {
      type: "snapshot",
      version: SYNC_PROTOCOL_VERSION,
      epoch: this.epoch,
      sessionId: this.sessionId,
      seq: this.seq,
      view: this.makeView(this.seq),
    };
    this.last = message;
    this.channel?.postMessage(message);
    try {
      localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(message));
    } catch {
      // Storage can be full or blocked; the live channel still works.
    }
  }

  private stop(): void {
    // A leftover snapshot would let the projector re-read a dead host forever.
    try {
      localStorage.removeItem(SYNC_STORAGE_KEY);
    } catch {
      // Storage may be blocked.
    }
    if (this.heartbeat !== null) {
      globalThis.clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    this.channel?.removeEventListener("message", this.handleMessage);
    this.channel?.close();
    globalThis.removeEventListener("pagehide", this.handlePageHide);
    globalThis.document?.removeEventListener("visibilitychange", this.handleVisibility);
  }

  destroy(): void {
    this.stop();
    this.setViewer(false);
  }
}
