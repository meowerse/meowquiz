# T1 — Monitors and viewer presence

**Status:** shipped in 0.3.

## Owned files

- `src-tauri/src/storage.rs`, `src-tauri/src/lib.rs`
- `src/services/shell.ts`
- `src/sync/host.ts`, `src/sync/viewer.ts`, `src/sync/latch.ts`
- `src/contracts/sync.ts`
- `src/core/settings.ts` (+ test)

## Delivered

- `list_monitors`, `open_viewer_window(fullscreen, monitor)`,
  `close_viewer_window`, `viewer_window_open`, `viewer_is_fullscreen`.
- Automatic monitor: first secondary, fallback primary; a single-screen laptop
  never gets a fullscreen window that hides the operator.
- `F10` and the toolbar toggle open/close the projector.
- Viewer liveness: `hello` + 2 s `viewer-ping` + `viewer-bye`; host exposes
  `setViewerListener` and times a viewer out after 7 s. Native poll reconciles a
  closed window.
- Settings: `presenterFullscreen` (default true) and `presenterMonitor` (-1 auto,
  clamped `-1…15`).

## Acceptance

- Unit: monitor picking (Rust), settings normalisation, latch ignores presence
  messages.
- E2E: opening a projector switches the operator to the cockpit; closing it
  returns the single-screen stage.
- `cargo test --manifest-path src-tauri/Cargo.toml` passes.
