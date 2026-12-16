# Offline use (web build)

After one visit, the hosted app works with no network: the operator window, the
projector (`/viewer`), the editor and settings.

- `bun run build` ends with `tools/gen-sw.ts`, which writes `dist/sw.js` listing
  every built file (HTML, hashed chunks, font, icons, manifest) with its sha256,
  under a cache named `meowquiz-<hash>`. The hash covers every file, `_headers`
  and the worker template, so any deploy change produces a new worker.
- The worker precaches all of them on install. The install fails (and the previous
  version keeps working) if any file is missing, redirected, or its bytes differ from
  the hash, for example during a deploy that serves a mix of two versions.
- Requests are answered cache-first. `/`, `/index`, `/viewer`, `/viewer/` and
  `/viewer` map to the precached HTML. Unknown paths, non-GET and cross-origin
  requests go to the network.
- In-app routes (`/library`, `/editor/<ref>`, `/setup`, `/play`; table in `src/ui/routes.ts`) are
  navigations answered with the cached `index.html` shell, offline included. `/remote` keeps its own
  HTML. The worker never answers `/api/**` or a missing asset.
- Production (Cloudflare Workers Assets, `not_found_handling: "none"`): `public/_redirects` holds the
  same routes as `200` rewrites to `/`, so a reload or deep link online gets the shell. It is an
  explicit list, never a catch-all: `/api/auth/*`, `/api/rooms*` and missing assets still 404
  (`tools/routes.test.ts`, `e2e/navigation.spec.ts`). The rewrite target `/` and the
  `drop-trailing-slash` interaction can only be confirmed on a real deploy (not verified here).
- Tauri is expected to serve `index.html` for every route through its asset protocol (SPA fallback);
  this is not verified (the desktop build was not run and the Tauri source was not checked). History API navigation is the same in WebView2.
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

## Readiness indicator

The main menu shows one status line, derived from the worker lifecycle
(`src/services/sw-update.ts`, a pure function of the registration so events can
arrive in any order):

| State        | Menu text                          | Meaning                                                     |
| ------------ | ---------------------------------- | ----------------------------------------------------------- |
| `installing` | Загрузка для работы офлайн…        | first visit, precache running; not offline-ready yet        |
| `ready`      | Доступно офлайн                    | every file is cached and verified                           |
| `updating`   | Скачивается новая версия…          | a new build is installing; the running one keeps working    |
| `waiting`    | Доступна новая версия + «Обновить» | the new build is installed and applies from the menu        |
| `busy`       | Закройте остальные окна…           | another window is open; close it and press «Обновить» again |
| `failed`     | Офлайн-режим недоступен            | the first install failed (the app still works online)       |

Nothing is shown in Tauri, in `vite dev` or in a browser without service workers.
A failed _update_ install (hash mismatch, mid-deploy mix) ends in `ready`: the old
version stays in charge.

## If the worker is broken

1. **Settings, Данные, Скачать копию** first: a `.mquiz` backup carries every quiz,
   image, wallpaper, setting and the saved game. The same text is in Settings under
   «Если офлайн-режим или обновление работает неправильно».
2. Close all MeowQuiz windows and reopen the site (updates apply on the next visit).
3. Unregister the worker (DevTools, Application, Service Workers; or the browser's
   site settings) but keep the site data. Only clear site data after a backup.
4. Operators of the site can ship the kill switch (below).

### Moving from the old workers.dev address to quiz.alxnko.dev

IndexedDB, caches and workers are per origin, so `meowquiz.alxnko.workers.dev` and
`quiz.alxnko.dev` do not share quizzes. Before switching: on the **old** address
download a `.mquiz` backup (Настройки, Данные, Скачать копию), open
`quiz.alxnko.dev`, and restore it there (Восстановить). Keep the old address until
the restore is verified; it is not deleted by visiting the new one.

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

On desktop, settings and session compare-and-write runs natively in Rust under an exclusive OS
lock (`.meowquiz.lock` in the active data root: `flock` on Unix, `LockFileEx` on Windows). The
OS releases the lock on exit or crash, so several desktop processes can share one portable root;
equal stamps keep the first committed file and a superseded write returns `false`. Writes fsync
the temp file, rename it into place, and fsync the parent directory on Unix where supported.

## After the first production deploy

Check on the live site that `caches.keys()` lists a `meowquiz-*` cache holding every
file of `sw.js`. If a Cloudflare feature rewrites HTML, the byte check fails every
install and the app silently never goes offline.

Editor edits are backed up locally after 900 ms idle and on blur or leaving the page. The
header reports saving, saved locally, or a retryable failure. After a reload/discard, reopening
the same quiz offers **Recover / Discard draft**; neither choice silently replaces the stored
quiz. Explicit Save commits the quiz. These recovery drafts belong to this browser profile
and account space and are not included in portable backups. Clearing site data also clears drafts.
