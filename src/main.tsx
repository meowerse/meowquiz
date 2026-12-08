import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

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
