# Offline use (web build)

After one visit, the hosted app works with no network: the operator window, the
projector (`/viewer.html`), the editor and settings.

- `bun run build` ends with `tools/gen-sw.ts`, which writes `dist/sw.js` listing
  every built file (HTML, hashed chunks, font, icons, manifest) under a cache named
  `meowquiz-<content hash>`.
- The worker precaches all of them on install; if any file fails, the install
  fails and the previous version keeps working.
- Requests are answered cache-first. `/` and `/viewer` (or `/viewer.html`) map to the
  precached HTML. Unknown paths, non-GET and cross-origin requests go to the network.
- It is registered only in production web builds (not `vite dev`, not Tauri).

## Updates

There is deliberately no `skipWaiting()`/`clients.claim()`. A new deploy installs in
the background but **applies only after all MeowQuiz tabs and windows are closed**
(then the next visit runs it), so lazy chunks always match the HTML in the tab. Old
caches are deleted on activation.

To force a refresh: DevTools, Application, Service Workers, Unregister (and Clear
site data if needed).

## Your data

Quizzes, settings and the saved game live in IndexedDB of **this browser profile**.
Another browser or profile starts empty; use Settings, Данные, backup to move them.
Settings shows whether the browser has marked the data as protected from clearing.
