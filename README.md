# MeowQuiz

Russian team quiz for a host and a projector. Two windows, one game: the
operator runs the board and scoring, the audience sees only what players should
see.

This is the successor to the frozen Godot build (`alxnko/justgame`, tag
`v1.0-godot`, single-screen only). It exists because the two-screen feature is a
desktop/browser UI problem, not a game-engine problem.

## Stack

- **Tauri 2** shell with a deliberately thin Rust layer (portable `data/`, atomic
  writes, monitor placement).
- **React + TypeScript + Vite**, run with **Bun**.
- **Tailwind** with the Quiet Stage tokens in `docs/DESIGN.md`.
- **BroadcastChannel** for operator ↔ audience synchronisation.
- **Playwright** for end-to-end tests, Vitest for rules.

## Status

Planning. The full task ledger, decisions and acceptance criteria live in
[docs/MEOWQUIZ-PLAN.md](docs/MEOWQUIZ-PLAN.md). Nothing in this repository is
implemented yet.

## Carried over from the Godot build

- `docs/DESIGN.md` — Quiet Stage palette, type scale, component rules.
- `docs/MEDIA.md` — media pipeline, `.justquiz` bundle format, security rules.
- `docs/SAVE_FORMAT.md` — schema 2, migration matrix.
- `assets/fonts/GolosText-Variable.ttf` (OFL) — Russian and Kyrgyz coverage.
