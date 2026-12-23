import { useEffect, useRef, useState } from "react";
import type { SessionView } from "../contracts/session";
import {
  isSyncMessage,
  SYNC_CHANNEL,
  SYNC_PROTOCOL_VERSION,
  SYNC_STORAGE_KEY,
  type SyncMessage,
} from "../contracts/sync";
import { followLanguage } from "../i18n";
import { decideMessage, type HostLatch, leaseExpired } from "./latch";

function readStoredMessage(): SyncMessage | null {
  try {
    const raw = localStorage.getItem(SYNC_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isSyncMessage(parsed)) return null;
    return parsed.type === "snapshot" || parsed.type === "patch" ? parsed : null;
  } catch {
    return null;
  }
}

/** Read-only viewer subscription with host latching, ordering and reconnect. */
export function useViewerSession(
  fallbackTheme: "dark" | "light",
  /** Filled with the sender for playback status; a no-op until a host is latched. */
  report?: { current: (slot: string, event: "blocked" | "failed" | "dismiss") => void },
): SessionView | null {
  const [stored] = useState<SyncMessage | null>(readStoredMessage);
  const initial = stored?.type === "snapshot" || stored?.type === "patch" ? stored : null;
  const [view, setView] = useState<SessionView | null>(initial?.view ?? null);
  const latch = useRef<HostLatch | null>(
    initial
      ? {
          epoch: initial.epoch,
          sessionId: initial.sessionId,
          lastSeq: initial.seq,
          // Give the stored host a lease, so a competing tab cannot hijack the
          // projector before the real host answers `hello`.
          seenAt: Date.now(),
        }
      : null,
  );

  useEffect(() => {
    let channel: BroadcastChannel | null = null;
    const hostId = (): { hostId: string } | Record<string, never> =>
      latch.current ? { hostId: latch.current.epoch } : {};
    const sendPing = (): void => {
      const message: SyncMessage = {
        type: "viewer-ping",
        version: SYNC_PROTOCOL_VERSION,
        ...hostId(),
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no targetOrigin
      channel?.postMessage(message);
    };
    if (report) {
      report.current = (slot, event) => {
        if (!latch.current) return;
        const message: SyncMessage = {
          type: "viewer-video",
          version: SYNC_PROTOCOL_VERSION,
          hostId: latch.current.epoch,
          slot,
          event,
        };
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no targetOrigin
        channel?.postMessage(message);
      };
    }
    const clearHost = (): void => {
      latch.current = null;
      setView(null);
    };
    const apply = (message: SyncMessage): void => {
      if (message.type !== "snapshot" && message.type !== "patch" && message.type !== "bye") return;
      const decision = decideMessage(latch.current, message, Date.now());
      if (decision.kind === "ignore") return;
      if (decision.kind === "clear") {
        clearHost();
        return;
      }
      const changed = latch.current?.epoch !== decision.latch.epoch;
      latch.current = decision.latch;
      if (changed) sendPing();
      if (message.type === "snapshot" || message.type === "patch") setView(message.view);
    };

    channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(SYNC_CHANNEL);
    const onMessage = (event: MessageEvent<unknown>): void => {
      if (isSyncMessage(event.data)) apply(event.data);
    };
    channel?.addEventListener("message", onMessage);

    const onStorage = (event: StorageEvent): void => {
      if (event.key !== SYNC_STORAGE_KEY) return;
      // The host removes its snapshot on shutdown; without BroadcastChannel
      // that is the only goodbye the projector gets.
      if (!event.newValue) {
        if (latch.current) clearHost();
        return;
      }
      try {
        const parsed: unknown = JSON.parse(event.newValue);
        if (isSyncMessage(parsed)) apply(parsed);
      } catch {
        // Ignore a truncated snapshot written by a closing tab.
      }
    };
    globalThis.addEventListener("storage", onStorage);
    // Tauri webviews and some browsers do not always deliver storage events
    // between windows; polling the same snapshot is a cheap, transport-free
    // fallback that also proves liveness via the host heartbeat.
    const poll = globalThis.setInterval(() => {
      const latest = readStoredMessage();
      if (latest) apply(latest);
      else if (latch.current && leaseExpired(latch.current, Date.now())) clearHost();
    }, 1500);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no targetOrigin
    channel?.postMessage({ type: "hello", version: SYNC_PROTOCOL_VERSION } satisfies SyncMessage);

    // Liveness: the host switches the operator into cockpit mode only while
    // the projector is actually open. `bye` makes a normal close instant.
    const ping = globalThis.setInterval(sendPing, 2000);
    sendPing();
    const sayBye = (): void => {
      const message: SyncMessage = {
        type: "viewer-bye",
        version: SYNC_PROTOCOL_VERSION,
        ...hostId(),
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no targetOrigin
      channel?.postMessage(message);
    };
    globalThis.addEventListener("pagehide", sayBye);

    return () => {
      sayBye();
      globalThis.clearInterval(poll);
      globalThis.clearInterval(ping);
      channel?.removeEventListener("message", onMessage);
      channel?.close();
      channel = null;
      globalThis.removeEventListener("storage", onStorage);
      globalThis.removeEventListener("pagehide", sayBye);
    };
  }, [report]);

  useEffect(() => {
    const mode = view?.themeMode ?? fallbackTheme;
    document.documentElement.dataset.theme = mode;
    document.documentElement.dataset.preset = "quiet";
    document.documentElement.style.colorScheme = mode;
    document.documentElement.dataset.reducedMotion = view?.reducedMotion ? "true" : "false";
    if (view?.language) followLanguage(view.language);
  }, [view, fallbackTheme]);

  return view;
}
