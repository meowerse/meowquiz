import { useEffect, useState } from "react";
import type { StorageAdapter } from "./contracts/storage";
import { createStorage } from "./services/storage";
import { prefersDark } from "./services/shell";
import { OperatorApp } from "./ui/operator";
import { Viewer } from "./ui/screens/viewer";
import { ServicesProvider } from "./ui/services-context";
import "./styles/base.css";

function isViewerRoute(): boolean {
  const nativeViewer =
    (globalThis as unknown as Record<string, unknown>)["__MEOWQUIZ_VIEWER__"] === true;
  return nativeViewer || globalThis.location.hash.startsWith("#/viewer");
}

export function App() {
  const [viewer, setViewer] = useState(isViewerRoute);
  const [storage] = useState<StorageAdapter>(createStorage);

  useEffect(() => {
    const onHash = (): void => setViewer(isViewerRoute());
    globalThis.addEventListener("hashchange", onHash);
    return () => globalThis.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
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
  return <OperatorApp storage={storage} />;
}
