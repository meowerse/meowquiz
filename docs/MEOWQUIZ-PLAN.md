# MeowQuiz Web Plan (operator + audience in a browser)

Status ledger for the next app. Nothing here is implemented yet; this file is the
contract so the work cannot be lost between sessions. Update it as tasks close.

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
| Stack for the web app              | **Tauri 2 + React + TypeScript + Vite + Tailwind**, Playwright for E2E.                                                                                                                                                                                                         | Multi-window presenter, ~10 MB binary, real Playwright coverage, free web build on `alxnko.dev`.                                                                                                                                                                                   |
| Data model                         | Reuse the Godot schema verbatim: compact Schema 2 JSON, `[[img:<file>\|s\|m\|l]]` tokens, `.justquiz` ZIP, portable `data/`.                                                                                                                                                    | The expensive design work is engine-agnostic; a rewrite must not redesign it.                                                                                                                                                                                                      |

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

1. Operator clicks **«Открыть экран зрителей»** → `window.open('/viewer', ...)`.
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

### Phase 0 — close the Godot branch (in progress)

| Task                                                                                                                    | Status      |
| ----------------------------------------------------------------------------------------------------------------------- | ----------- |
| Fix dual-mode host controls, verdict text, presenter retention/results, cancel-on-back, monitor re-placement, F10 state | done        |
| Promote temporary probes into `tools/verify_app.tscn` (29 assertions) and wire into `tools/gate.ps1` (11 suites)        | done        |
| Independent review findings closed                                                                                      | done        |
| Final gate + rebuild `build/justgame.exe` + push                                                                        | in progress |
| Tag `v1.0-godot`, keep as reference build                                                                               | open        |

### Phase 1 — scaffold (MeowQuiz)

| Task                                                                   | Acceptance                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------ |
| `bun create` Vite + React + TS, Tailwind, Biome, Vitest, Playwright    | `bun run dev`, `bun run check`, `bun run gate` all run |
| Port `docs/DESIGN.md` tokens to CSS custom properties + Tailwind theme | light/dark switch, contrast checks pass                |
| Port `DesignPalette`/`DesignTokens` equivalents                        | no hardcoded colours outside the token file            |
| App shell, routing, settings store (Zustand), i18n-ready Russian copy  | menu renders                                           |

### Phase 2 — data layer (port, do not redesign)

| Task                                                                           | Acceptance                                            |
| ------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Schema 2 models + validation + legacy importer                                 | Godot-exported quizzes load unchanged                 |
| Portable `data/` folder (Tauri) + File System Access fallback (web: IndexedDB) | copy folder to another PC, quizzes and images survive |
| Inline image grammar `[[img:file\|s\|m\|l]]` + renderer                        | tokens in question, answer and every option           |
| Media import: downscale ≤2560, WebP, SHA-256 dedupe                            | same image imported twice yields one file             |
| `.justquiz` export/import (zip, zip-slip rejection)                            | round-trip preserves bytes                            |
| Session snapshot + continue game                                               | restart resumes the same board                        |

### Phase 3 — gameplay

| Task                                                      | Acceptance                                 |
| --------------------------------------------------------- | ------------------------------------------ |
| Board 1–10 × 1–10, ragged, scoring 100–1000               | same rules as Godot, covered by unit tests |
| Question screen: text + choice, host verdict, reveal gate | reveal only on host action                 |
| Results with ties, replay                                 | ranking matches core tests                 |
| Undo, host score adjust, early finish                     | each covered by a test                     |

### Phase 4 — presenter

| Task                                                                            | Acceptance                                        |
| ------------------------------------------------------------------------------- | ------------------------------------------------- |
| `BroadcastChannel` host/viewer, snapshot + patch + seq                          | viewer reconstructs state after reload            |
| Viewer tab: board, question, options, scores, results                           | no host controls, no answer before reveal         |
| Second-screen flow (popup + gesture fullscreen + screen picker where supported) | documented fallback when unsupported              |
| Playwright: two pages, host drives, viewer asserts                              | including "open viewer mid-question after reveal" |

### Phase 5 — polish and release

| Task                                                        | Acceptance                           |
| ----------------------------------------------------------- | ------------------------------------ |
| Playwright visual snapshots at 1280×720 and 1920×1080       | stable baselines in CI               |
| Accessibility pass (focus, contrast, keyboard)              | axe clean, no keyboard traps         |
| Rebranding: name, icon, splash, `alxnko.dev` footer, domain | brand consistent, UI still serious   |
| Windows build + web deploy                                  | installer and `quiz.alxnko.dev` live |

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
