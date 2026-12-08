import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { initLanguage } from "./i18n";
import { isTauri } from "./services/shell";
import { watchUpdates } from "./services/sw-update";

// A deploy replaces hashed chunks; a stale tab that fails to load one reloads once.
window.addEventListener("vite:preloadError", () => {
  try {
    if (sessionStorage.getItem("chunk-reload")) return;
    sessionStorage.setItem("chunk-reload", "1");
  } catch {
    return;
  }
  location.reload();
});

initLanguage();

const container = document.getElementById("root");
if (!container) throw new Error("root element missing");

// Ask the browser not to evict IndexedDB under storage pressure; a denial or a
// missing API (Tauri keeps files on disk, tests) is fine and stays silent.
void navigator.storage?.persist?.().catch(() => false);

// Offline after one visit (web build only: Tauri serves local files, dev HMR must stay live).
// Registration after load never competes with startup; failure is silent.
if (import.meta.env.PROD && "serviceWorker" in navigator && !isTauri()) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then(watchUpdates)
      .catch(() => undefined);
  });
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
