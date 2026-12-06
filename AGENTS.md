# meowquiz — Agent Instructions

Single source of truth for every agent (OpenCode, Claude Code, T3 delegates).

## What this is

MeowQuiz: a Russian team quiz for 2-5 teams, played live. The host drives the
board on a laptop; players watch a second window full screen on a projector.
Web build and desktop build share one TypeScript codebase.

The Godot predecessor lives at `alxnko/justgame` (tag `v1.0-godot`). Read its
`docs/` for the settled rules and data formats. Do not port Godot code, only
behaviour.

## Always: the Ponytail ladder (mandatory)

Every agent, every change, no exceptions: read the code you are about to touch,
then take the first rung that holds — **does it need to exist → already in this
repo → standard library → browser/Tauri native → installed dependency → one line
→ minimum code**. Full ruleset: `docs/PONYTAIL.md`, also available as the
`ponytail` skill.

- No new dependency before the slice that needs it; if the platform covers it
  (`BroadcastChannel`, `Intl`, `createImageBitmap`, `crypto.subtle`), do not add a
  package.
- Never cut validation, data-loss handling, security, accessibility or error
  recovery to save lines.
- Mark deliberate shortcuts with `// shortcut: <why, when to revisit>`.
- Every reply ends with what was skipped or not checked.

## Architecture (strict)

```text
src/            React app: screens, components, state, presenter sync
src/core/       Pure TypeScript: models, scoring, validation, rich-text tokens
src/storage/    Storage adapter interface (Tauri adapter | OPFS adapter)
src-tauri/      Thin Rust: portable data root + atomic file commands (~120 lines)
docs/           Design, media and save-format contracts
e2e/            Playwright specs, including the two-window presenter flow
```

Rules:

- `src/core/` is pure TS. No DOM, no storage, no window APIs. It must run in
  Vitest and in a Web Worker.
- UI never touches the filesystem directly. Everything goes through the storage
  adapter; on desktop it calls Tauri commands, on web it uses OPFS/IndexedDB.
- The audience window is a read-only replica. It never mutates game state; it
  applies sequenced patches from the host and asks for a snapshot on reconnect.
- The correct answer must never reach the audience before an explicit host
  reveal. This is a hard rule, tested with Playwright.
- `src-tauri/` stays thin. If a change requires heavy Rust, first check whether
  it belongs in shared TypeScript.

## Conventions

Follow `docs/PONYTAIL.md`: understand the touching code first, then take the
first rung that holds (needed at all → already here → standard library → browser
or Tauri native → installed dependency → one line → minimum code). Never cut
validation, data-loss handling, security or accessibility. No new dependency
before the slice that needs it.

- TypeScript strict, no `any` in `src/core`.
- UI copy in Russian; identifiers, comments and docs in English.
- UTF-8 without BOM, LF line endings.
- Never rewrite files through PowerShell `Set-Content`/`Out-File`; PowerShell 5.1
  mangles UTF-8 Cyrillic. Use editor tools or explicit UTF-8 APIs.
- Design tokens only: no hardcoded colours, spacing or font sizes in components.
- Theme must stay readable on a custom background photo (scrim floor enforced).

## Commands

```bash
bun install
bun run dev          # Vite dev server
bun run tauri dev    # desktop shell
bun run test         # Vitest unit rules
bun run e2e          # Playwright, includes the operator + audience flow
bun run build        # web build
bun run tauri build  # portable desktop build
```

## Verification gates

A change is done only with command output:

- `bun run test` and `bun run e2e` green.
- Presenter specs cover: open before a game, mid-question before reveal, after
  reveal, after a pick, on results, and viewer reload → snapshot.
- Geometry checks at 1280x720 and 1920x1080: no clipped text, no overflow, no
  controls smaller than 44x44.
- Portable build: `./data` is created beside the executable and survives a copy
  to another folder.

## Work ownership

- `src/core/`, `src/storage/`, `src/screens/<screen>/`, `src/presenter/`,
  `src-tauri/`, `docs/` are separate slices. One owner per slice at a time.
- Shared integration points (`src/app/*`, `vite.config.ts`, `tauri.conf.json`)
  have a single owner: the orchestrator.

## Git hygiene

Conventional Commits, one capability per branch/PR, no `--no-verify`, never
commit `node_modules/`, `dist/`, `src-tauri/target/`, `data/`,
`playwright-report/` or `test-results/`.
