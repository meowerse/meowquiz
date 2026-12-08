import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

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

const container = document.getElementById("root");
if (!container) throw new Error("root element missing");

// Ask the browser not to evict IndexedDB under storage pressure; a denial or a
// missing API (Tauri keeps files on disk, tests) is fine and stays silent.
void navigator.storage?.persist?.().catch(() => false);

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
