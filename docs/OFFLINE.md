# Offline use (web build)

After one visit, the hosted app works with no network: the operator window, the
projector (`/viewer.html`), the editor and settings.

- `bun run build` ends with `tools/gen-sw.ts`, which writes `dist/sw.js` listing
  every built file (HTML, hashed chunks, font, icons, manifest) with its sha256,
  under a cache named `meowquiz-<hash>`. The hash covers every file, `_headers`
  and the worker template, so any deploy change produces a new worker.
- The worker precaches all of them on install. The install fails (and the previous
  version keeps working) if any file is missing, redirected, or its bytes differ from
  the hash, for example during a deploy that serves a mix of two versions.
- Requests are answered cache-first. `/`, `/index`, `/viewer`, `/viewer/` and
  `/viewer.html` map to the precached HTML. Unknown paths, non-GET and cross-origin
  requests go to the network.
- Registered only in production web builds (not `vite dev`, not Tauri).

## Updates

A new deploy installs in the background and **never takes over by itself**; lazy
chunks must always match the HTML in the open tab. It applies when all MeowQuiz
windows are closed (the next visit runs it), or from the menu: when a new version is
waiting, the main menu (never a game, editor or projector) shows «Доступна новая
версия» with «Обновить». The worker calls `skipWaiting()` only on that message, and
only when no other MeowQuiz window is open; otherwise the menu asks to close the
others. The page then reloads once. Old caches are deleted on activation.

To force a refresh: DevTools, Application, Service Workers, Unregister (and Clear
site data if needed).

## Rules for deploys

- Every deploy must ship a valid `/sw.js`. Use `bun run build` (via `scripts/deploy.sh`),
  never plain `vp build`, which leaves no worker for the new files.
- Local preview on `127.0.0.1:4173` registers a worker too. If a stale one serves old
  files after rebuilding, unregister it in DevTools or use a fresh profile.

## Emergency kill switch

If a bad version is stuck on browsers:

1. `bun run build && bun tools/gen-sw.ts --kill` (replaces `dist/sw.js`).
2. Deploy `dist`. `/sw.js` is `no-cache`, so browsers fetch it on the next visit.

The kill worker takes over at once, deletes all `meowquiz-*` caches, unregisters
itself and reloads open windows. Ship a normal build afterwards to turn offline
mode back on.

## Your data

Quizzes, settings and the saved game live in IndexedDB of **this browser profile**.
Another browser or profile starts empty; use Settings, Данные, backup to move them.
Settings shows whether the browser has marked the data as protected from clearing.
Safari clears site data (including IndexedDB) after 7 days without a visit unless the
site is installed to the Home Screen or Dock: keep a backup copy.

## After the first production deploy

Check on the live site that `caches.keys()` lists a `meowquiz-*` cache holding every
file of `sw.js`. If a Cloudflare feature rewrites HTML, the byte check fails every
install and the app silently never goes offline.
