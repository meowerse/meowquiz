import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { StorageAdapter } from "./contracts/storage";
import { createStorage } from "./services/storage";
import { prefersDark } from "./services/shell";
import { OperatorApp } from "./ui/operator";
import { Viewer } from "./ui/screens/viewer";
import { ServicesProvider } from "./ui/services-context";
import "./styles/base.css";

function isNativeViewer(): boolean {
  return (globalThis as unknown as Record<string, unknown>)["__MEOWQUIZ_VIEWER__"] === true;
}

// The control page is part of the connected chunk: an offline-only build never contains it.
const RemotePage = __MQ_CONNECTED__ ? lazy(() => import("./ui/screens/remote")) : () => null;

/** Only these two paths exist; `/remote` is served by its own HTML entry (remote.html). */
const REMOTE = "/remote";

export function App() {
  const [viewer] = useState(isNativeViewer);
  const [storage] = useState<StorageAdapter>(createStorage);
  // Real URLs, not hashes: reload, deep link and the back button all land where they should.
  const [path, setPath] = useState(() => (location.pathname === REMOTE ? REMOTE : "/"));
  const [startAt, setStartAt] = useState<"connect" | undefined>(undefined);

  useEffect(() => {
    document.documentElement.dataset.preset = "quiet";
    if (!document.documentElement.dataset.theme) {
      document.documentElement.dataset.theme = prefersDark() ? "dark" : "light";
    }
  }, []);

  useEffect(() => {
    const onPop = (): void => {
      setPath(location.pathname === REMOTE ? REMOTE : "/");
      setStartAt(undefined);
    };
    globalThis.addEventListener("popstate", onPop);
    return () => globalThis.removeEventListener("popstate", onPop);
  }, []);

  const go = useCallback((to: string, at?: "connect") => {
    if (location.pathname !== to) history.pushState(null, "", to);
    setPath(to);
    setStartAt(at);
  }, []);

  if (viewer) {
    const fallback = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    return (
      <ServicesProvider storage={storage}>
        <Viewer fallbackTheme={fallback} />
      </ServicesProvider>
    );
  }
  if (__MQ_CONNECTED__ && path === REMOTE) {
    return (
      <ServicesProvider storage={storage}>
        <Suspense fallback={null}>
          <RemotePage onMenu={() => go("/")} onSetup={() => go("/", "connect")} />
        </Suspense>
      </ServicesProvider>
    );
  }
  return <OperatorApp storage={storage} onRemote={() => go(REMOTE)} startAt={startAt} />;
}
