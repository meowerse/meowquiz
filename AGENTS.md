# meowquiz — Agent Instructions

Single source of truth for every agent (OpenCode, Claude Code, T3 delegates).

## What this is

MeowQuiz: a team quiz (Russian and English UI) for 2-12 teams, played live. The host drives the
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
src/contracts/  Frozen wire types: quiz, session view, sync protocol, storage
src/core/       Pure TypeScript: models, scoring, validation, rich-text, ids
src/services/   Storage adapters (Tauri FS | IndexedDB | memory), library, media
src/sync/       BroadcastChannel host link, viewer hook, audience view builder
src/i18n/       ru/en dictionaries, t()/tn(), language store (no dependency)
src/ui/         React screens, components, native dialogs, editor helpers
src-tauri/      Thin Rust: portable root, safe joins, atomic writes, viewer window
docs/           Design, media and save-format contracts
e2e/            Playwright specs, including the two-window projector flow
public/         Pre-paint theme script, manifest, favicon, security headers
tools/          Guards (colours, determinism, disables, i18n), token generator, strict-CSP static server
```

Rules:

- `src/core/` and `src/contracts/` are pure TS. No DOM, no storage, no window
  APIs. They run under `bun test`.
- UI never touches the filesystem directly. Everything goes through the storage
  adapter; on desktop it calls Tauri commands, on web it uses IndexedDB.
- The audience window is a read-only replica. It never mutates game state; it
  applies sequenced patches from the host and asks for a snapshot on reconnect.
- The correct answer must never reach the audience before an explicit host
  reveal. This is a hard rule, tested with Playwright.
- `src-tauri/` stays thin. If a change requires heavy Rust, first check whether
  it belongs to shared TypeScript.
- **Window creation must be an `async` Tauri command on Windows.** A synchronous
  command that calls `WebviewWindowBuilder::build()` deadlocks WebView2 and
  leaves a blank viewer window; this is a documented Tauri limitation.
- The projector is a dedicated `viewer.html` entry for the browser and a
  pre-boot `__MEOWQUIZ_VIEWER__` flag for the Tauri `index.html` window. Never
  rely on a hash alone for the second screen.

## Conventions

Follow `docs/PONYTAIL.md`: understand the touching code first, then take the
first rung that holds (needed at all → already here → standard library → browser
or Tauri native → installed dependency → one line → minimum code). Never cut
validation, data-loss handling, security or accessibility. No new dependency
before the slice that needs it.

- TypeScript strict, no `any` in `src/core`.
- UI copy is localised, Russian (source) and English: every user-visible string
  lives in `src/i18n/ru.ts` + `src/i18n/en.ts` and is read through `t()` / `tn()`
  (plurals via `Intl.PluralRules`). No Cyrillic literals elsewhere in `src/`
  (`bun tools/check-i18n.ts`; demo quiz data and tests are allowlisted). Language is
  autodetected from `navigator.languages` (Russian -> ru, anything else -> en) with a
  Settings override; the projector follows the host via `SessionView.language`.
  Quiz content is never translated. Identifiers, comments and docs in English.
- UTF-8 without BOM, LF line endings.
- Never rewrite files through PowerShell `Set-Content`/`Out-File`; PowerShell 5.1
  mangles UTF-8 Cyrillic. Use editor tools or explicit UTF-8 APIs.
- Design tokens only: no hardcoded colours, spacing or font sizes in components.
- Theme must stay readable on a custom background photo (scrim floor enforced).

## Commands

```bash
bun install
bun run dev          # Vite dev server
bun run check        # tokens + vp check (format/lint/types) + guards
bun run test         # bun test src (pure rules and contracts)
bun run e2e          # Playwright, includes the two-window flow
bun run build        # production web build
bun run gate         # check + test + build + e2e
bun run bench        # data-path benchmark (list, palette, migration, backup, stats)
```

Desktop commands (Rust toolchain required):

```bash
cargo test --manifest-path src-tauri/Cargo.toml
bunx @tauri-apps/cli@2 build
```

## Verification gates

A change is done only with command output:

- `bun run check` (tokens + `tsc --noEmit` + Oxfmt/Oxlint + guards),
  `bun run test`, `bun run build` and `bunx playwright test` all exit 0.
- Presenter specs cover: open before a game, mid-question before reveal, after
  reveal, after a pick, on results, and a viewer opened late (snapshot recovery).
- Every E2E test fails on uncaught errors, console/CSP errors and any request
  that leaves localhost (`e2e/fixtures.ts`).
- Geometry checks at 960x540, 1280x720 and 1920x1080 × dark/light: no horizontal
  overflow, no control smaller than 44x44, axe clean.
- Rust storage tests: `cargo test --manifest-path src-tauri/Cargo.toml`.
- Benchmarks: `bun run bench` prints list, palette, migration, backup and stats timings.
- Cross-platform CI (`web-cross`, `rust-cross`) runs on macOS (web) and Ubuntu/macOS/Windows (rust); Linux web is the `web` job.
- Portable build: `./data` is created beside the executable and survives a copy
  to another folder.

## Work ownership

- `src/core/`, `src/services/`, `src/sync/`, `src/ui/screens/<screen>/`,
  `src-tauri/`, `docs/` are separate slices. One owner per slice at a time.
- Shared integration points (`src/contracts/*`, `src/App.tsx`,
  `src/ui/operator.tsx`, `vite.config.ts`, `tsconfig.json`, `tauri.conf.json`)
  have a single owner: the orchestrator.
- Builders run only their slice's fast check (`vp check` + `bun test <path>`);
  the orchestrator runs the single full gate after integration.

## Orchestration (mandatory for multi-file work)

State lives on disk, not in chat. The entry agent is
`.opencode/agents/orchestrator.md`, which is denied direct edits to `src/core/`,
`src/services/`, `src/sync/`, `src/ui/screens/`, `src-tauri/` and `e2e/`.

1. Read [`docs/ROADMAP.md`](docs/ROADMAP.md) and the relevant card in
   [`docs/tasks/`](docs/tasks/). If the card does not exist, write it first
   (owned files, ≤5 read files, acceptance, slice test).
2. Dispatch one `builder` per disjoint slice **in parallel**. Two builders must
   never touch the same file.
3. Integrate cross-slice wiring yourself, then run **one** read-only `reviewer`
   pass and resolve every Critical/Important finding against the files.
4. Run the full gate once on the integrated tree and record the verbatim result.
5. Keep sessions short: checkpoint into the card and start a fresh session after
   roughly 40 turns or one merged PR. Premium models are for review and hard
   design questions only.

## Git hygiene

Conventional Commits, one capability per branch/PR, no `--no-verify`, never
commit `node_modules/`, `dist/`, `src-tauri/target/`, `data/`,
`playwright-report/` or `test-results/`.
