# Feature parity: Godot `v1.0-godot` → MeowQuiz

This is the audit the rewrite is measured against. The Godot build at tag
`v1.0-godot` is the rules and data reference; this table records what was
ported, what was improved, and what was deliberately dropped.

Legend: **yes** = works and is covered by a test; **better** = works and has a
stronger implementation than the original; **n/a** = not applicable; **dropped**
= intentionally not shipped, with the reason in the last section.

## Core game

| Feature                                             | Godot | MeowQuiz                                                          |
| --------------------------------------------------- | ----- | ----------------------------------------------------------------- |
| Quiz picker, team count 2–5, start                  | yes   | yes                                                               |
| Resume unfinished game                              | yes   | **better** — resumes the exact open question, reveal and pick     |
| Team names, colours, duplicate-name disambiguation  | yes   | yes                                                               |
| Enter advances team inputs and submits the last row | yes   | yes                                                               |
| Board 1–10 × 1–10, ragged themes                    | yes   | **better** — 10×10 verified at 960×540 and 1920×1080              |
| Values 100–1000, turn rotation, answered cells      | yes   | yes                                                               |
| Progressive counter and live scoreboard             | yes   | yes                                                               |
| Undo last resolution                                | yes   | yes                                                               |
| Manual host score correction                        | yes   | yes — native dialog, ±100 per team                                |
| Finish the game early                               | yes   | yes — confirmed dialog, closes remaining cells                    |
| Text and 4-option choice questions                  | yes   | yes                                                               |
| 2-6 option choice questions, True/False preset      | no    | **better** — Godot loads such a quiz as invalid (plays only 4)    |
| Reveal gate; answer only after host action          | yes   | **better** — enforced by discriminated types and E2E              |
| Host verdict (correct / wrong)                      | yes   | **better** — full-screen on the projector, docked bar on the host |
| Split operator cockpit when a projector is open     | no    | **better** — private answer card, compact prompt, host rail       |
| Results, ties, replay, menu                         | yes   | yes                                                               |
| Team colour palette                                 | yes   | yes (`colorIndex` + generated tokens)                             |

## Content, media & persistence

| Feature                                                   | Godot | MeowQuiz                                                                     |
| --------------------------------------------------------- | ----- | ---------------------------------------------------------------------------- |
| Editor: search, list, new, duplicate, delete              | yes   | yes                                                                          |
| Title, 1–10 themes, 1–10 questions, drafts                | yes   | yes                                                                          |
| Text/choice switch, correct radio, validation             | yes   | yes                                                                          |
| Draft status vs playable status                           | yes   | yes                                                                          |
| Confirm before destructive/unsaved exit                   | yes   | **better** — native `<dialog>`, cancel focused first                         |
| Inline `[[img:file\|s\|m\|l]]` in prompt, answer, options | yes   | **better** — caret insertion, S/M/L picker, live preview, lightbox           |
| Media import: downscale ≤2560, WebP, SHA-256 dedupe       | yes   | yes                                                                          |
| Image loading without layout jumps                        | yes   | yes — reserved `max-height`, object-fit                                      |
| Stage wallpaper + dim (scrim floor)                       | yes   | yes, mirrored to the projector                                               |
| Compact schema 2 JSON, deterministic keys                 | yes   | yes                                                                          |
| Portable `data/` beside the executable                    | yes   | yes                                                                          |
| Atomic writes, temp cleanup, `.bak` rollback              | yes   | yes                                                                          |
| Safe joins and quiz-id sanitisation                       | yes   | yes                                                                          |
| `.justquiz` export/import                                 | yes   | yes — compatible manifest, zip-slip, magic + decode checks, staged media     |
| Full-data portable backup (`.mquiz`)                      | no    | **better** — all quizzes, media, wallpaper, settings and session             |
| Read the current Godot `data/quizzes/` layout             | yes   | yes (same schema and layout)                                                 |
| Older flat `data/*.json` migration                        | yes   | yes — array/dict legacy shapes, legacy settings, media kept, source archived |
| Settings + active session survive restart                 | yes   | yes                                                                          |
| Web build persistence                                     | n/a   | **better** — IndexedDB adapter                                               |

## Presentation & operations

| Feature                                       | Godot                             | MeowQuiz                                                         |
| --------------------------------------------- | --------------------------------- | ---------------------------------------------------------------- |
| Projector board, question, reveal, results    | experimental (export build blank) | **better** — native Tauri window, verified in browser E2E        |
| Projector has no host controls                | yes                               | yes                                                              |
| Open projector at any moment                  | limited                           | **better** — late join, board/question/reveal/pick/results       |
| Projector recovery after host reload          | n/a                               | **better** — session resume + host epoch latch                   |
| Second operator tab cannot hijack projector   | n/a                               | **better** — heartbeat + lease                                   |
| Fullscreen on projector                       | yes                               | yes — true toggle, fades out unless hovered; single-screen guard |
| Monitor choice for projector                  | yes                               | yes — auto second screen, explicit picker, single-screen guard   |
| Fullscreen operator (`F11` / `Alt+Enter`)     | yes                               | yes (shortcuts; window state is not persisted)                   |
| Theme dark/light/auto, pre-paint              | yes                               | **better** — `/theme-init.js`, no white flash                    |
| Reduced motion                                | yes                               | yes                                                              |
| 44 px targets, focus rings, keyboard          | yes                               | yes - F10, Esc, Space, 1-4, F11/Alt+Enter                        |
| axe / WCAG AA at three viewports × two themes | n/a                               | **better** — automated Playwright + axe matrix                   |
| Offline, no CDN, strict CSP                   | n/a                               | **better** — `_headers`, CSP test server, remote-request guard   |
| XSS-safe text                                 | Godot labels                      | **better** — React escaping proven with payload E2E              |

## Settings matrix (Godot `AppSettings` → MeowQuiz)

| Setting                           | Godot            | MeowQuiz                                                                              |
| --------------------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| `theme_mode`                      | auto/dark/light  | yes                                                                                   |
| `team_count`                      | 2–5              | yes                                                                                   |
| `reduced_motion`                  | yes              | yes                                                                                   |
| `background_image`                | yes              | yes                                                                                   |
| `background_dim`                  | 0–0.85           | yes, floored at 0.5 for contrast                                                      |
| `fullscreen`                      | yes              | yes (`F11`, `Alt+Enter`)                                                              |
| `presenter_fullscreen`            | yes              | yes — default on, but a single-screen laptop stays windowed                           |
| `presenter_screen`                | monitor index    | yes — `-1` auto (first secondary), explicit monitor picker in settings                |
| Legacy `{"color": {r,g,b}}`       | yes              | yes — converted to a guarded custom canvas on first load                              |
| Legacy flat `settings` (no ext)   | yes              | yes — imported once and archived to `_legacy_backup/`                                 |
| `last_quiz_id`                    | yes              | yes                                                                                   |
| `accent` custom                   | yes              | yes — optional, guarded to keep ink/links/focus AA on any canvas                      |
| `background` custom colour        | yes              | yes — optional, derives surface/text/muted with contrast checks                       |
| `panel_opacity`                   | yes              | yes — 55–100% panel fill over the scrimmed wallpaper                                  |
| `presenter_scale`                 | 0.8–2.0          | yes — 80–200% projector typography slider, mirrored to the projector                  |
| `ui_scale`                        | 0.8–1.4          | yes — 80–140% operator zoom, persisted                                                |
| Drag an image onto settings       | yes              | yes — dropzone on the 16:9 preview in browser and native (HTML5 drop enabled)         |
| Storage stats panel               | yes              | yes — quizzes/media/backgrounds file counts and sizes, refreshed on open              |
| `window_position` / `window_size` | yes              | yes — geometry restored on launch and persisted while the window moves                |
| Question timer                    | no               | **better** — host-controlled 30–300 s countdown mirrored to the projector             |
| Presenter notes per question      | no               | **better** — host-only notes in the editor and cockpit, never in the audience payload |
| Settings reset                    | yes              | yes — confirmed reset restores defaults and removes the wallpaper                     |
| `presenter_enabled`               | removed in Godot | n/a                                                                                   |

## Deliberately dropped, with reasons

- **Custom colours are supported, not dropped**: settings expose accent, canvas
  and focus colours. `src/core/palette.ts` derives ink, links, controls and focus
  from the chosen canvas and nudges each one until it clears its AA/UI floor, so
  arbitrary input cannot produce unreadable chrome. Wallpapers keep their floored
  dim overlay.
- **All Godot presentation settings are now present**: panel opacity, projector
  text scale, operator UI scale, window geometry, drag-and-drop wallpaper and
  the storage stats panel. Panel opacity uses the scrim floor and is covered by
  an axe run with a wallpaper at 55%.
- **Flat `./data/*.json` migration**: implemented here and covered by unit and
  Playwright tests. Godot's `user://justgame` tree is also imported natively on
  first launch (quizzes, media, backgrounds, settings), without overwriting
  newer files.
- **Godot's texture LRU cache and benchmarks**: replaced by browser object URLs
  and IndexedDB/Tauri reads; no cache invalidation code to maintain.

## Verification

A feature is only "yes" above when a command proves it:

```bash
bun run check        # tokens, tsc, Oxlint/Oxfmt, colour/determinism guards
bun test src         # rules, contracts, storage, legacy import, backup, media cache, bundles, latch (122 tests)
bun run build        # production web build
bunx playwright test # 55 two-window / split cockpit / parity / legacy / axe / CSP / media / keyboard tests
cargo test --manifest-path src-tauri/Cargo.toml   # 9 Rust tests (storage, monitors, geometry, imports, atomic writes)
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
bun run bench        # list 200 quizzes, palette, legacy migration, backup, stats
```
