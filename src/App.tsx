import { lazy, Suspense, useEffect, useState } from "react";
import type { StorageAdapter } from "./contracts/storage";
import { createStorage } from "./services/storage";
import { prefersDark } from "./services/shell";
import { ArenaEntry } from "./ui/arena-entry";
import { OperatorApp } from "./ui/operator";
import { HOME, nav, useRoute } from "./ui/navigation-react";
import { Viewer } from "./ui/screens/viewer";
import { ServicesProvider } from "./ui/services-context";
import "./styles/base.css";
import "./styles/play.css";
import "./styles/author.css";
import "./styles/preferences.css";

function isNativeViewer(): boolean {
  return (globalThis as unknown as Record<string, unknown>)["__MEOWQUIZ_VIEWER__"] === true;
}

// The control page is part of the connected chunk: an offline-only build never contains it.
const RemotePage = __MQ_CONNECTED__ ? lazy(() => import("./ui/screens/remote")) : () => null;

export function App() {
  const [viewer] = useState(isNativeViewer);
  const [storage] = useState<StorageAdapter>(createStorage);
  // The audience window never touches history: it is its own entry (viewer.html / native flag).
  useState(() => {
    if (!viewer) nav.start();
  });
  const route = useRoute();
  const [startAt, setStartAt] = useState<"connect" | undefined>(undefined);

  useEffect(() => {
    if (__MQ_ARENA__) {
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (!key?.startsWith("mq:arena:join:")) continue;
          let expiresAt: unknown;
          try {
            expiresAt = JSON.parse(localStorage.getItem(key) ?? "null")?.expiresAt;
          } catch {
            expiresAt = null;
          }
          if (
            typeof expiresAt !== "number" ||
            !Number.isSafeInteger(expiresAt) ||
            expiresAt <= Date.now()
          )
            localStorage.removeItem(key);
        }
      } catch {
        /* Browser storage can be disabled. */
      }
    }
    document.documentElement.dataset.preset = "quiet";
    if (!document.documentElement.dataset.theme) {
      document.documentElement.dataset.theme = prefersDark() ? "dark" : "light";
    }
  }, []);

  if (viewer) {
    const fallback = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    return (
      <ServicesProvider storage={storage}>
        <Viewer fallbackTheme={fallback} />
      </ServicesProvider>
    );
  }
  // A projector or player in a second tab must never compete for the Board host lock.
  // Guest player/viewer routes work without preview. Only the host sign-in entry is preview-gated.
  if (__MQ_ARENA__ && route.name === "arena" && route.ref !== "host") {
    const params = new URLSearchParams(location.search);
    const viewerCode = params.get("viewer");
    return (
      <ServicesProvider storage={storage}>
        <ArenaEntry
          mode={viewerCode === null ? "join" : "viewer"}
          code={viewerCode ?? params.get("code") ?? ""}
        />
      </ServicesProvider>
    );
  }
  if (__MQ_CONNECTED__ && route.name === "remote") {
    return (
      <ServicesProvider storage={storage}>
        <Suspense fallback={null}>
          <RemotePage
            onMenu={() => nav.back(HOME)}
            onSetup={() => {
              setStartAt("connect");
              nav.push(HOME);
            }}
          />
        </Suspense>
      </ServicesProvider>
    );
  }
  return (
    <OperatorApp
      storage={storage}
      onRemote={() => {
        setStartAt(undefined);
        nav.push({ name: "remote" });
      }}
      startAt={startAt}
    />
  );
}
