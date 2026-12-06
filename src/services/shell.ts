type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

interface TauriInternals {
  invoke?: Invoke;
}

export function getTauriInvoke(): Invoke | null {
  const internals = (globalThis as unknown as Record<string, TauriInternals | undefined>)[
    "__TAURI_INTERNALS__"
  ];
  return typeof internals?.invoke === "function" ? internals.invoke : null;
}

export function isTauri(): boolean {
  return getTauriInvoke() !== null;
}

export function prefersDark(): boolean {
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
}

/**
 * Opens the projector window. In the browser this must run inside the click
 * handler so the popup is not blocked; in Tauri a native window is created.
 */
export async function openViewer(fullscreen = true): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke<void>("open_viewer_window", { fullscreen });
    return;
  }
  const url = new URL(globalThis.location.href);
  url.hash = "#/viewer";
  const opened = globalThis.open(url.toString(), "meowquiz-viewer", "popup,width=1280,height=720");
  if (!opened) throw new Error("Браузер заблокировал окно зрителей — разрешите всплывающие окна");
}

/** Fullscreen for the projector window; browser fallback uses the gesture API. */
export async function setViewerFullscreen(fullscreen: boolean): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke<void>("set_viewer_fullscreen", { fullscreen });
    return;
  }
  try {
    if (fullscreen) await document.documentElement.requestFullscreen();
    else if (document.fullscreenElement) await document.exitFullscreen();
  } catch {
    // Browsers can reject fullscreen without a direct gesture; the window stays usable.
  }
}

export async function openDataFolder(): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) await invoke<void>("open_data_folder");
}

/** Browser/Tauri download for `.justquiz` exports. */
export function downloadBytes(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.slice().buffer], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** F11 / Alt+Enter on the operator window, native in Tauri and browser. */
export async function toggleFullscreen(): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke<boolean>("toggle_window_fullscreen", { label: "main" });
    return;
  }
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    // Browsers can refuse fullscreen without a direct user gesture.
  }
}

export type ThemeMode = "auto" | "dark" | "light";

export function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  return prefersDark() ? "dark" : "light";
}

/** Applies theme to the document and mirrors it for the pre-paint script. */
export function applyTheme(mode: ThemeMode): "dark" | "light" {
  const resolved = resolveTheme(mode);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.preset = "quiet";
  document.documentElement.style.colorScheme = resolved;
  try {
    localStorage.setItem("meowquiz:theme", resolved);
    localStorage.setItem("meowquiz:theme-mode", mode);
  } catch {
    // Private mode can reject writes; the in-memory theme still applies.
  }
  return resolved;
}
