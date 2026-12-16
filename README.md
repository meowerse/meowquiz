# MeowQuiz

Team quiz (Russian and English UI, chosen automatically) for a host and a projector. Two windows, one game: the
operator runs the board and scoring, the audience sees only what players should
see.

This is the successor to the frozen Godot build (`alxnko/justgame`, tag
`v1.0-godot`, single-screen only). It exists because the two-screen feature is a
desktop/browser UI problem, not a game-engine problem.

## What works

- **Operator**: menu, team setup, 1–10 × 1–10 board, text and choice questions,
  reveal gate, verdicts, undo, score correction, turn switching, early finish,
  results, restart.
- **Split mode**: when the projector is connected the host switches to a compact
  cockpit with a private «Только для ведущего» answer card, a host rail for turn
  and ±100 score fixes, and a docked verdict bar; the audience gets the full
  stage and a full-bleed verdict.
- **Smart, timer and notes**: host-controlled 30–300 s countdown mirrored to the
  projector; optional per-question presenter notes visible only on the host;
  inline images in prompt/answer/options plus editor drag-and-drop.
- **Appearance**: panel opacity, operator UI scale, projector text scale,
  custom colours with guardrails, wallpaper with a live 16:9 scrim preview,
  drag-and-drop wallpaper.
- **Editor**: quiz list, title, themes, questions, text/choice toggle, images in
  prompt/answer/options, live previews, notes, drafts, validation, delete
  confirmation, `Ctrl+S`, `.justquiz` export and import.
- **Audience**: a read-only projector that can be opened at any moment — menu,
  board, mid-question, after reveal, after a pick, or on results — with the
  operator's theme and stage wallpaper, no brand chrome on any stage.
- **Projector control**: auto-placement on the second monitor, fullscreen toggle,
  `F10` open/close, explicit monitor picker in settings.
- **Persistence**: quizzes, settings and an active session (including the open
  question) survive reloads; desktop uses a portable `data/` folder, the web
  build uses IndexedDB. A full `.mquiz` backup moves quizzes, media, wallpaper,
  settings and the saved game to another PC or flash drive.
- **Godot compatibility**: a copied old `data/` folder is imported on first
  launch — flat array/dict quizzes, legacy settings, images — rewritten as
  canonical schema 2 with the originals archived, never overwritten. On desktop
  the same import also finds Godot's `user://justgame` tree automatically.
- **Single-screen presenter mode**: without a projector, the «Режим показа» switch
  (eye icon, remembered per device) hides the host toolbar so the host's screen is
  the audience's. It steps aside when a projector connects, never shows notes, and
  never changes what is revealed. Reveal, verdict and timer controls stay.
- **Offline**: no CDN, no analytics, no remote requests; bundled Golos Text and
  a strict CSP served by the E2E server.
- **Accessibility**: 44 px targets, 2 px focus rings, WCAG AA tokens, axe-clean
  menu and projector, `prefers-contrast` and `prefers-reduced-motion` support.
- **Full parity audit**: [docs/PARITY.md](docs/PARITY.md).
- **Performance**: [docs/PERFORMANCE.md](docs/PERFORMANCE.md) and `bun run bench`.
- **Brand rules**: [docs/BRAND.md](docs/BRAND.md) — mint cat, mint action,
  app-first voice.

## Portable use

The desktop app keeps everything in `data/` **next to `meowquiz.exe`** when that
folder is writable. To use MeowQuiz from a flash drive or move the whole show to
another PC:

1. Copy the extracted app folder (or the installed folder) together with `data/`.
2. Start `meowquiz.exe`; it keeps using the same `data/` tree.
3. If the folder is read-only (for example `Program Files` without rights), the
   app falls back to `%APPDATA%\meowquiz\data` and says so in Настройки → Данные.

For a single portable archive use **Настройки → Данные → Скачать копию**: the
`.mquiz` file carries every quiz, image, wallpaper, setting and the saved game,
and restores on any machine.

## Stack

- **Tauri 2** shell with a deliberately thin Rust layer: portable `data/`, safe
  joins, atomic writes, and native viewer-window creation. Release builds use
  the Windows GUI subsystem, so launching the app never opens a console window.
- **React 19 + TypeScript + Vite+ (Rolldown)**, run with **Bun**.
- **Plain CSS custom properties** generated from [`design/tokens.json`](design/tokens.json)
  (Quiet Stage), not Tailwind.
- **BroadcastChannel** plus a localStorage snapshot for the operator ↔ audience
  link, sequenced and session-scoped.
- **bun test** for pure rules and **Playwright** for the two-window flow,
  accessibility matrix and strict-CSP/offline checks.

## Commands

```bash
bun install
bun run dev      # Vite dev server
bun run build    # production web build
bun run check    # tokens + formatting + lint + types + guards
bun run test     # pure unit tests (bun test)
bun run e2e      # Playwright (build first)
bun run gate     # check + test + build + e2e
bun run e2e:webkit  # WebKit smoke in the official Playwright container (docker/podman; installs nothing on the host)
```

Parallel worktrees can override local e2e ports: `MQ_E2E_PORT` (offline, default 4173; offline-update server uses +18),
`MQ_LIBRARY_PORT` (default 4181), `MQ_CONNECTED_PORT` (default 4180) and `MQ_ARENA_PORT` (default 4182).
For host-wide admission of heavy local verification across worktrees, use
`bun scripts/verify-admission.ts light|heavy -- <command>`; see [docs/CI.md](docs/CI.md).

Desktop:

```bash
cd src-tauri && cargo test
bunx @tauri-apps/cli@2 build   # requires the Tauri CLI
```

## Docs

- [docs/MEOWQUIZ-PLAN.md](docs/MEOWQUIZ-PLAN.md) — decisions, task ledger and
  the modern patterns adopted or deliberately skipped.
- [docs/DESIGN.md](docs/DESIGN.md) — Quiet Stage palette, type scale, component
  rules.
- [docs/SAVE_FORMAT.md](docs/SAVE_FORMAT.md) — schema 2 (frozen Godot contract).
- [docs/MEDIA.md](docs/MEDIA.md) — images, bundles and security rules.
- [docs/CI.md](docs/CI.md) — local verification admission, cache/artifact measurements and
  hosted-runner failure policy.

`assets/fonts/GolosText-Variable.woff2` (a Cyrillic + Latin subset of Golos Text) is licensed under the SIL OFL 1.1.

## Web hosting

The web build (https://quiz.alxnko.dev, also meowquiz.alxnko.workers.dev) is a static site on Cloudflare (Workers static assets, free tier; config in `wrangler.jsonc`, security headers from `public/_headers`). Deploy from a clean, up-to-date `main`: `CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… bun run deploy`. `/viewer.html` redirects to `/viewer` (same file), which is fine for the projector window.
