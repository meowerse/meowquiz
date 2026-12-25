import { StrictMode, useEffect, useState } from "react";
import type { StorageAdapter } from "./contracts/storage";
import { createRoot } from "react-dom/client";
import { SYNC_STORAGE_KEY } from "./contracts/sync";
import { initLanguage } from "./i18n";
import { createStorage } from "./services/storage";
import { ServicesProvider } from "./ui/services-context";
import { Viewer } from "./ui/screens/viewer";
import { ConnectedViewer } from "./ui/screens/viewer-connected";
import "./styles/base.css";
import "./styles/play.css";

initLanguage();

const container = document.getElementById("root");
if (!container) throw new Error("root element missing");

const fallback = document.documentElement.dataset.theme === "light" ? "light" : "dark";
const rootStorage = createStorage();
const DISPLAY_KEY = "meowquiz:display";
/** Must equal the window name `openViewer` (src/services/shell.ts) passes to `window.open`. */
const PROJECTOR_WINDOW = "meowquiz-viewer";

/**
 * `/viewer` is two things: the local projector (BroadcastChannel from the host window, the
 * default and the offline path) and the connected display (a room code or a previous pairing).
 * The code in `#join=CODE` is read once and removed from the address bar.
 */
function route(): { connected: boolean; code: string | null } {
  if (!__MQ_CONNECTED__) return { connected: false, code: null };
  const match = /^#join=([A-Za-z0-9]{8})$/.exec(location.hash);
  if (match) history.replaceState(null, "", location.pathname + location.search);
  // The host app opens the projector as a window named like this: it is ALWAYS the local one, a
  // display paired earlier in the same browser must never replace it.
  let paired = false;
  if (window.name !== PROJECTOR_WINDOW) {
    try {
      paired = localStorage.getItem(DISPLAY_KEY) !== null;
    } catch {
      // storage blocked: only an explicit link or button can start connected mode
    }
  }
  return {
    connected: Boolean(match) || location.hash === "#connect" || paired,
    code: match?.[1] ?? null,
  };
}

/**
 * Cloud library: the projector opens the same account-scoped root as the host (spec 2.8, F12) so a
 * cloud quiz's images load. The host writes `accounts/state.json.active` before opening the window;
 * re-read on focus because the active space can change while the projector stays open. Compiled
 * out (with its lazy chunk) unless VITE_MQ_LIBRARY=1.
 */
function useSpaceStorage(): StorageAdapter {
  const [storage, setStorage] = useState(rootStorage);
  useEffect(() => {
    if (!__MQ_LIBRARY__) return undefined;
    let alive = true;
    const refresh = (): void => {
      void import("./services/library-spaces").then(async (m) => {
        const next = await m.activeStorage(rootStorage);
        if (alive) setStorage((prev) => (prev === next || m.sameSpace(prev, next) ? prev : next));
      });
    };
    // The host publishes after a library switch; a projector that stays unfocused hears that.
    const onPublish = (event: StorageEvent): void => {
      if (event.key === SYNC_STORAGE_KEY) refresh();
    };
    refresh();
    globalThis.addEventListener("storage", onPublish);
    globalThis.addEventListener("focus", refresh);
    return () => {
      alive = false;
      globalThis.removeEventListener("focus", refresh);
      globalThis.removeEventListener("storage", onPublish);
    };
  }, []);
  return storage;
}

function ViewerRoot() {
  const [state, setState] = useState(route);
  useEffect(() => {
    const onHash = (): void => {
      if (__MQ_CONNECTED__ && location.hash === "#connect")
        setState({ connected: true, code: null });
    };
    globalThis.addEventListener("hashchange", onHash);
    return () => globalThis.removeEventListener("hashchange", onHash);
  }, []);
  return __MQ_CONNECTED__ && state.connected ? (
    <ConnectedViewer initialCode={state.code} />
  ) : (
    <Viewer
      fallbackTheme={fallback}
      {...(__MQ_CONNECTED__ ? { onConnect: () => setState({ connected: true, code: null }) } : {})}
    />
  );
}

function SpaceProvider() {
  const storage = useSpaceStorage();
  return (
    <ServicesProvider storage={storage}>
      <ViewerRoot />
    </ServicesProvider>
  );
}

createRoot(container).render(
  <StrictMode>
    <SpaceProvider />
  </StrictMode>,
);
