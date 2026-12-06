# MeowQuiz Web Plan (operator + audience in a browser)

Status ledger for the app. The operator, projector, editor, persistence, media
pipeline and verification suites are implemented; this file records decisions so
the work cannot be lost between sessions. Update it as tasks close.

## 1. Decision log

| Question                           | Decision                                                                                                                                                                                                                                                                        | Why                                                                                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Godot or web + Tauri?              | **Godot is frozen as the reference build `v1.0-godot`. MeowQuiz is built in Tauri 2 + React and becomes the product.**                                                                                                                                                          | The remaining Godot pain (105 MB exe, hand-rolled UI harness, `.tres` theming, second-window hacks) is structural, not fixable by more patches. The spec, schema and design are already engine-agnostic, so a rewrite reuses the expensive thinking and drops the engine friction. |
| Godot presenter (two screens)      | **Experimental, not a release feature.** The same presenter renders correctly in a debug scene and comes up empty in the exported build, which points at native child-window / borderless / content-scale behaviour in the export path. Two-screen product work moves to Tauri. | A feature that cannot be reproduced reliably in the shipped binary must not be claimed as working, and chasing engine-level window compositing is the worst possible use of time before a rewrite.                                                                                 |
| What the frozen Godot build is for | Single-screen play, editor, portable data, `.justquiz`, and as a rules reference.                                                                                                                                                                                               | It is genuinely good at all of those; only the projector window is unreliable.                                                                                                                                                                                                     |
| Delete the Godot project?          | **No.** Tag it, keep the working `.exe`, keep `rewrite/godot-4-7` for archaeology.                                                                                                                                                                                              | It is a proven fallback for a real event, and it documents the rules and bug fixes the new app must reproduce.                                                                                                                                                                     |
| Rebranding now or during review?   | **Not now.** Close the Godot branch as `justgame` and tag it. Apply the new brand in the new app.                                                                                                                                                                               | Renaming strings mid-fix mixes two unrelated changes in one diff and makes the review worthless. The Godot build stays a working backup.                                                                                                                                           |
| Rebrand in Godot later?            | Optional, ~30 minutes: app title, window title, splash, icon, menu eyebrow, `alxnko.dev` footer.                                                                                                                                                                                | Cheap, but only worth doing if the Godot build will be shown.                                                                                                                                                                                                                      |
| Name                               | **MeowQuiz** (`quiz.alxnko.dev`), with the interface staying serious.                                                                                                                                                                                                           | Fits the Meowerse family next to `Meowsenger`; needs no explanation in English or Russian.                                                                                                                                                                                         |
| Stack for the web app              | **Tauri 2 + React 19 + TypeScript + Vite+ (Rolldown), plain CSS tokens**, Playwright for E2E.                                                                                                                                                                                   | Multi-window presenter, ~10 MB binary, real Playwright coverage, free web build on `alxnko.dev`. Vite+ replaced Vite + Biome + standalone tsc; plain CSS keeps the token pipeline one file.                                                                                        |
| Data model                         | Reuse the Godot schema verbatim: compact Schema 2 JSON, `[[img:<file>\|s\|m\|l]]` tokens, `.justquiz` ZIP, portable `data/`.                                                                                                                                                    | The expensive design work is engine-agnostic; a rewrite must not redesign it.                                                                                                                                                                                                      |

### 1.1 Status at a glance

Implemented and verified on this branch:

| Area          | State  | Evidence                                                                               |
| ------------- | ------ | -------------------------------------------------------------------------------------- |
| Contracts     | frozen | discriminated `QuestionWire`, `SessionView.reveal`, validated `SyncMessage`            |
| Core rules    | done   | 59 `bun test` cases: board, scoring, undo, ties, persistence round-trip                |
| Operator UI   | done   | menu, teams, board 1–10, question, results, settings                                   |
| Projector     | done   | board, question, reveal gate, results, late-join snapshot recovery                     |
| Editor        | done   | quiz/theme/question CRUD, text/choice, media import, draft validation                  |
| Storage       | done   | Tauri portable FS + IndexedDB + memory; atomic writes; safe joins                      |
| Sync          | done   | BroadcastChannel + localStorage snapshot, session id + monotonic seq                   |
| Media         | done   | downscale ≤2560, WebP, SHA-256 dedupe, inline token renderer                           |
| Accessibility | done   | axe clean, 44 px targets, 6 viewport × theme combinations                              |
| Offline/CSP   | done   | `_headers`, strict CSP test server, remote-request guard                               |
| Rust          | done   | `cargo test` green after MSVC Build Tools install                                      |
| Release       | ready  | web build, Windows exe and NSIS installer green; `quiz.alxnko.dev` deploy still manual |

### 1.2 Modern patterns adopted (from `ait-quiz`, `alatoo-gps`, `meowerse`, `taxi`)

| Pattern                                   | Why it earns its place                                            |
| ----------------------------------------- | ----------------------------------------------------------------- |
| Native `<dialog>` confirmations           | focus trap, Esc and backdrop for free; cancel is focused first    |
| Pre-paint `/theme-init.js`                | the projector never flashes white on a dark auditorium            |
| IndexedDB storage for the web build       | images exceed the localStorage quota; same adapter interface      |
| Strict-CSP static server in E2E           | CSP violations and any remote request fail locally                |
| `settled(page)` before axe                | no false contrast failures from animations                        |
| XSS payload in E2E                        | proves React escaping; no `dangerouslySetInnerHTML` anywhere      |
| Grapheme + invisible-character validation | pasted zero-width text never counts as content                    |
| Instant colour switches                   | only transform/opacity animate; no half-faded low-contrast frames |
| Reserved image geometry                   | `max-height: 40vh; object-fit: contain` stops layout jumps        |
| Typed, closed contracts                   | redaction and sync ordering are enforced by types + tests         |

Deliberately skipped (Ponytail): Zustand (one state object + `useState` is
enough), i18n frameworks (Russian-only v1), modal/toast/drag-drop libraries
(native `<dialog>`, CSS, ARIA), Tailwind (plain CSS tokens), WOFF2 subsetting
(no font tooling in CI; the bundled TTF is 180 KB after Vite).

## 2. Two tabs, one game (the core question)

**Yes — two browser tabs can share one game with no server, and this is the
default design.**

`BroadcastChannel` is a same-origin message bus available in every modern
browser. The operator tab is authoritative; the audience tab is a read-only
replica.

```text
operator tab ──BroadcastChannel("meowquiz-session")──▶ audience tab
      │                                                    │
      └── owns state, scores, reveal, navigation            └── renders only
```

Message protocol (versioned, sequence-numbered):

| Message    | Direction     | Payload                                                           |
| ---------- | ------------- | ----------------------------------------------------------------- |
| `hello`    | viewer → host | protocol version, wants snapshot                                  |
| `snapshot` | host → viewer | full serialized session + stage + reveal flags                    |
| `patch`    | host → viewer | `{seq, stage, themeIndex, questionIndex, reveal, picked, scores}` |
| `bye`      | either        | tab closing                                                       |

Rules that make it robust:

1. **Host is the single source of truth.** The viewer never mutates; it only
   renders patches. A viewer that reconnects asks for `snapshot`.
2. **Monotonic `seq`.** A viewer drops out-of-order patches, so a slow tab can
   never show a stale question after a newer one.
3. **Reveal is an explicit field**, never inferred: players see the answer only
   when the host sets `reveal=true`, exactly like the Godot presenter.
4. **Fallbacks, in order:** `BroadcastChannel` → `SharedWorker` (single shared
   state, no duplicate host) → `localStorage` `storage` events. All are
   same-origin and server-free.
5. **Across devices** (phone as buzzer, second laptop as display) needs a relay:
   a tiny WebSocket service, or WebRTC with manual signalling. Out of scope for
   v1; keep the protocol transport-agnostic so it can be added later.

### Getting the audience onto the second screen

Browsers cannot move a window to another display on their own. The honest flow:

1. Operator clicks **«Экран зрителей»** → `window.open('viewer.html', ...)`, a dedicated viewer entry.
   This must be inside the click handler, or the popup is blocked.
2. The viewer window calls `document.documentElement.requestFullscreen()` after
   its own user gesture (a big "На весь экран" button) — fullscreen without a
   gesture is rejected by every browser.
3. Where the **Window Management API** exists (`getScreenDetails()`), offer a
   screen picker and position the window on the chosen display automatically.
   Where it does not, show "перетащите окно на второй экран и нажмите F11".
4. Remember the choice in `settings`, but never auto-fullscreen without a
   gesture — a browser will simply ignore it.

In Tauri the same code runs in a `WebviewWindow`, where `availableMonitors()` and
`setFullscreen()` are native, so the desktop build gets true fullscreen on a
chosen monitor with no gesture limitation. One React app, two shells.

## 3. Task ledger

### Phase 0 — close the Godot branch (done)

| Task                                                                                                                    | Status |
| ----------------------------------------------------------------------------------------------------------------------- | ------ |
| Fix dual-mode host controls, verdict text, presenter retention/results, cancel-on-back, monitor re-placement, F10 state | done   |
| Promote temporary probes into `tools/verify_app.tscn` (29 assertions) and wire into `tools/gate.ps1` (11 suites)        | done   |
| Independent review findings closed                                                                                      | done   |
| Final gate + rebuild `build/justgame.exe` + push                                                                        | done   |
| Tag `v1.0-godot`, keep as reference build                                                                               | done   |

### Phase 1 — scaffold (done)

| Task                                                  | Acceptance                                              | State |
| ----------------------------------------------------- | ------------------------------------------------------- | ----- |
| Vite+ + React + TS + Bun, no Tailwind/Biome/Vitest    | `bun run check`, `bun test src`, `bun run build` run    | done  |
| Port DESIGN tokens to generated CSS custom properties | contrast tests, no raw colours outside `tokens.gen.css` | done  |
| `DesignPalette`/`DesignTokens` equivalents            | no hardcoded colours in `src` (guard)                   | done  |
| App shell, hash routing, settings, Russian copy       | menu renders                                            | done  |

### Phase 2 — data layer (done except bundles)

| Task                                                    | Acceptance                                     | State                                                         |
| ------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------- |
| Schema 2 models + validation + legacy importer          | Godot fixture and legacy array parse unchanged | done                                                          |
| Portable `data/` (Tauri) + IndexedDB fallback           | copy folder / reload keeps quizzes and images  | done                                                          |
| Inline image grammar `[[img:file\|s\|m\|l]]` + renderer | tokens in question, answer and options         | done                                                          |
| Media import: downscale ≤2560, WebP, SHA-256 dedupe     | same image imported twice yields one file      | done                                                          |
| `.justquiz` export/import (ZIP, zip-slip rejection)     | round-trip preserves bytes                     | done — compatible manifest, staged media, magic/decode checks |
| Session snapshot + continue game                        | reload resumes board, scores, open question    | done                                                          |

### Phase 3 — gameplay (done)

| Task                                                      | Acceptance                                     | State |
| --------------------------------------------------------- | ---------------------------------------------- | ----- |
| Board 1–10 × 1–10, ragged, scoring 100–1000               | same rules as Godot, unit-tested               | done  |
| Question screen: text + choice, host verdict, reveal gate | reveal only on host action                     | done  |
| Results with ties, replay                                 | ranking matches core tests                     | done  |
| Undo, host score adjust, early finish                     | undo, ±100 correction dialog, confirmed finish | done  |

### Phase 4 — presenter (done)

| Task                                                                    | Acceptance                                     | State |
| ----------------------------------------------------------------------- | ---------------------------------------------- | ----- |
| `BroadcastChannel` host/viewer, session id + seq                        | viewer reconstructs after reload               | done  |
| Viewer: board, question, options, scores, results                       | no host controls, no answer before reveal      | done  |
| Second-screen flow (popup + gesture fullscreen; native window in Tauri) | documented fallback                            | done  |
| Playwright: two pages, host drives, viewer asserts                      | includes late open after reveal and at results | done  |

### Phase 5 — polish and release (partial)

| Task                                              | Acceptance                                   | State                                             |
| ------------------------------------------------- | -------------------------------------------- | ------------------------------------------------- |
| Visual regression snapshots                       | stable baselines in CI                       | **not automated** — geometry + axe matrix instead |
| Accessibility pass                                | axe clean, 44 px, keyboard, 10×10 at 960×540 | done                                              |
| Wallpaper + dim + presenter fullscreen + F11      | mirrored projector/settings                  | done                                              |
| Rebranding: name, icon, favicon, manifest, footer | brand consistent                             | done                                              |
| Parity audit against `v1.0-godot`                 | all ported/dropped features recorded         | [PARITY.md](PARITY.md)                            |
| Windows exe + NSIS installer                      | verified native operator + projector windows | done — `MeowQuiz_0.2.0_x64-setup.exe`             |
| Web deploy                                        | `quiz.alxnko.dev` live                       | **manual** — no domain access in this environment |

## 4. What carries over unchanged

- `docs/DESIGN.md` (Quiet Stage) — palette, type scale, spacing, component rules.
- `docs/MEDIA.md` — media pipeline, bundle format, security rules.
- `docs/SAVE_FORMAT.md` — schema 2, migration matrix.
- The scoring rules and every bug fixed in this rewrite (double scoring, cell
  locking, duplicate names, case-insensitive ids, atomic writes).
- The gate philosophy: a claim is not evidence; tests must fail when the product
  is broken.

## 5. Explicit non-goals for v1

Accounts, cloud sync, realtime multiplayer across the internet, audio, and
localisation beyond Russian. Each adds surface area without serving a host with
a laptop and a projector.

## 6. Architecture decision: thin Rust, thick TypeScript

Chosen after comparing a full-Rust Tauri app, a Tauri + Bun sidecar, and a
shared-TypeScript design. The Rust layer stays deliberately tiny so agents almost
never need to touch it after scaffolding.

| Layer   | Technology                                                                                 | Responsibility                                                      |
| ------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Shell   | Tauri 2 (Rust)                                                                             | Window creation, multi-monitor placement, portable storage commands |
| App     | React + TypeScript + Vite, run with **Bun**                                                | Every screen, state, presenter sync, editor                         |
| Styling | Tailwind + CSS custom properties                                                           | Quiet Stage tokens, light/dark, frosted panels                      |
| Images  | `createImageBitmap` + `OffscreenCanvas.convertToBlob({type:"image/webp"})` in a Web Worker | Downscale and WebP encode without Rust crates                       |
| Bundles | `fflate`                                                                                   | `.justquiz` ZIP in ~8 KB, zip-slip checks in TypeScript             |
| Sync    | `BroadcastChannel`                                                                         | Operator ↔ audience windows and tabs                                |
| Tests   | Vitest + **Playwright**                                                                    | Unit rules, real clicks, DOM geometry, screenshots                  |

Rust surface (about 120 lines, written once):
`get_storage_info`, `read_bytes`, `write_bytes_atomic` (tmp + rename + rollback),
`remove_entry`, `rename_entry`, `list_dir`, `open_data_folder` — all strictly
scoped inside the resolved portable data root.

Rejected alternatives:

- **Bun sidecar inside Tauri**: ships a 60-90 MB runtime, adds a second process
  and IPC, and destroys the size advantage for zero benefit.
- **Heavy Rust for images/ZIP**: duplicates logic that must also run in the
  browser build, and slows `cargo` iteration.
- **Electrobun**: elegant, but Windows support is effectively Win 11+, which
  rules out older classroom and office machines.

Consequence: the desktop build stays around 6-10 MB, the web build on
`quiz.alxnko.dev` runs the same TypeScript with an OPFS/IndexedDB storage
adapter, and Playwright covers both shells.
