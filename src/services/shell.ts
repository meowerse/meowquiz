import { t } from "../i18n";
type Invoke = <T>(command: string, args?: Record<string, unknown> | Uint8Array) => Promise<T>;

interface TauriInternals {
  invoke?: Invoke;
}

/**
 * Raw IPC body: `u32` LE name length, the UTF-8 name, then the file bytes. A JSON number array
 * would cost several times the file in memory, which a 100 MB video cannot afford.
 */
export function frameBytes(name: string, bytes: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(name);
  const frame = new Uint8Array(4 + head.length + bytes.length);
  new DataView(frame.buffer).setUint32(0, head.length, true);
  frame.set(head, 4);
  frame.set(bytes, 4 + head.length);
  return frame;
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

export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  primary: boolean;
}

let browserViewer: Window | null = null;

/** Native monitor list; queried on demand so a display plugged in later shows up. */
export async function listMonitors(): Promise<MonitorInfo[]> {
  const invoke = getTauriInvoke();
  if (!invoke) return [];
  try {
    return await invoke<MonitorInfo[]>("list_monitors");
  } catch {
    return [];
  }
}

export interface WindowGeometry {
  width: number;
  height: number;
  x: number;
  y: number;
}

export async function getWindowGeometry(label = "main"): Promise<WindowGeometry | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<WindowGeometry>("get_window_geometry", { label });
  } catch {
    return null;
  }
}

export async function setWindowGeometry(geometry: WindowGeometry, label = "main"): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke<void>("set_window_geometry", {
    label,
    width: geometry.width,
    height: geometry.height,
    x: geometry.x,
    y: geometry.y,
  });
}

export async function isMainWindowFullscreen(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return Boolean(document.fullscreenElement);
  try {
    return await invoke<boolean>("window_is_fullscreen", { label: "main" });
  } catch {
    return false;
  }
}

export async function isMainWindowMaximized(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("window_is_maximized", { label: "main" });
  } catch {
    return false;
  }
}

export async function isMainWindowMinimized(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("window_is_minimized", { label: "main" });
  } catch {
    return false;
  }
}

export interface GodotImportSummary {
  projects: number;
  quizzes: number;
  media: number;
  backgrounds: number;
  settings: boolean;
}

/** Copies a Godot `user://justgame` tree into the portable root (native only). */
export async function importGodotUserData(): Promise<GodotImportSummary | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<GodotImportSummary>("import_godot_user_data");
  } catch {
    return null;
  }
}

export interface ViewerOptions {
  fullscreen?: boolean;
  monitor?: number;
}

/**
 * Opens (or focuses) the projector window. In the browser this must run inside
 * the click handler so the popup is not blocked; in Tauri a native window is
 * created on the requested monitor.
 */
export async function openViewer(options: ViewerOptions = {}): Promise<void> {
  const fullscreen = options.fullscreen ?? true;
  const monitor = options.monitor ?? -1;
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke<void>("open_viewer_window", { fullscreen, monitor });
    return;
  }
  if (browserViewer && !browserViewer.closed) {
    browserViewer.focus();
    return;
  }
  // Dev (Vite) has no html_handling; production serves /viewer (Cloudflare drops ".html").
  const url = new URL(import.meta.env.DEV ? "viewer.html" : "viewer", globalThis.location.href);
  const opened = globalThis.open(url.toString(), "meowquiz-viewer", "popup,width=1280,height=720");
  if (!opened) throw new Error(t("err.popupBlocked"));
  browserViewer = opened;
  // The host keeps operating the board; do not leave focus on the projector.
  globalThis.focus();
}

export async function closeViewer(): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke<void>("close_viewer_window");
    return;
  }
  browserViewer?.close();
  browserViewer = null;
}

export async function isViewerOpen(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      return await invoke<boolean>("viewer_window_open");
    } catch {
      return false;
    }
  }
  return browserViewer !== null && !browserViewer.closed;
}

/** One call for the F10 / toolbar toggle. */
export async function toggleViewer(options: ViewerOptions = {}): Promise<boolean> {
  if (await isViewerOpen()) {
    await closeViewer();
    return false;
  }
  await openViewer(options);
  return true;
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

/** True while the projector window is actually fullscreen. */
export async function isViewerFullscreen(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      return await invoke<boolean>("viewer_is_fullscreen");
    } catch {
      return false;
    }
  }
  return Boolean(document.fullscreenElement);
}

export async function toggleViewerFullscreen(): Promise<void> {
  await setViewerFullscreen(!(await isViewerFullscreen()));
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
  // Firefox/Safari can abort the download if the URL is revoked synchronously.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Desktop export: writes into `data/exports/` so the file is portable and never
 * hidden behind a WebView download prompt. Returns the absolute path.
 */
export async function saveExportFile(bytes: Uint8Array, filename: string): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  return invoke<string>("save_export", frameBytes(filename, bytes));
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
