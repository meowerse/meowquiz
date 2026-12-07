# MeowQuiz

Russian team quiz for a host and a projector. Two windows, one game: the
operator runs the board and scoring, the audience sees only what players should
see.

This is the successor to the frozen Godot build (`alxnko/justgame`, tag
`v1.0-godot`, single-screen only). It exists because the two-screen feature is a
desktop/browser UI problem, not a game-engine problem.

## What works

- **Operator**: menu, team setup, 1–10 × 1–10 board, text and choice questions,
  reveal gate, verdicts, undo, score correction, early finish, results, restart.
- **Editor**: quiz list, title, themes, questions, text/choice toggle, images in
  prompt/answer/options, drafts, validation, delete confirmation, `.justquiz`
  export and import.
- **Audience**: a read-only projector that can be opened at any moment — menu,
  board, mid-question, after reveal, after a pick, or on results — with the
  operator’s theme and stage wallpaper.
- **Persistence**: quizzes, settings and an active session (including the open
  question) survive reloads; desktop uses a portable `data/` folder, the web
  build uses IndexedDB.
- **Offline**: no CDN, no analytics, no remote requests; bundled Golos Text and
  a strict CSP served by the E2E server.
- **Accessibility**: 44 px targets, 2 px focus rings, WCAG AA tokens, axe-clean
  menu and projector, `prefers-contrast` and `prefers-reduced-motion` support.
- **Full parity audit**: [docs/PARITY.md](docs/PARITY.md).
- **Brand rules**: [docs/BRAND.md](docs/BRAND.md) — mint cat, mint action,
  app-first voice.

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
```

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

`assets/fonts/GolosText-Variable.ttf` is licensed under the SIL OFL 1.1.
