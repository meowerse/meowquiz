# Feature parity: Godot `v1.0-godot` → MeowQuiz

This is the audit the rewrite is measured against. The Godot build at tag
`v1.0-godot` is the rules and data reference; this table records what was
ported, what was improved, and what was deliberately dropped.

Legend: **yes** = works and is covered by a test; **better** = works and has a
stronger implementation than the original; **n/a** = not applicable; **dropped**
= intentionally not shipped, with the reason in the last section.

## Core game

| Feature                                             | Godot | MeowQuiz                                                      |
| --------------------------------------------------- | ----- | ------------------------------------------------------------- |
| Quiz picker, team count 2–5, start                  | yes   | yes                                                           |
| Resume unfinished game                              | yes   | **better** — resumes the exact open question, reveal and pick |
| Team names, colours, duplicate-name disambiguation  | yes   | yes                                                           |
| Enter advances team inputs and submits the last row | yes   | yes                                                           |
| Board 1–10 × 1–10, ragged themes                    | yes   | **better** — 10×10 verified at 960×540 and 1920×1080          |
| Values 100–1000, turn rotation, answered cells      | yes   | yes                                                           |
| Progressive counter and live scoreboard             | yes   | yes                                                           |
| Undo last resolution                                | yes   | yes                                                           |
| Manual host score correction                        | yes   | yes — native dialog, ±100 per team                            |
| Finish the game early                               | yes   | yes — confirmed dialog, closes remaining cells                |
| Text and 4-option choice questions                  | yes   | yes                                                           |
| Reveal gate; answer only after host action          | yes   | **better** — enforced by discriminated types and E2E          |
| Host verdict (correct / wrong)                      | yes   | yes                                                           |
| Results, ties, replay, menu                         | yes   | yes                                                           |
| Team colour palette                                 | yes   | yes (`colorIndex` + generated tokens)                         |

## Content, media & persistence

| Feature                                                   | Godot | MeowQuiz                                                                 |
| --------------------------------------------------------- | ----- | ------------------------------------------------------------------------ |
| Editor: search, list, new, duplicate, delete              | yes   | yes                                                                      |
| Title, 1–10 themes, 1–10 questions, drafts                | yes   | yes                                                                      |
| Text/choice switch, correct radio, validation             | yes   | yes                                                                      |
| Draft status vs playable status                           | yes   | yes                                                                      |
| Confirm before destructive/unsaved exit                   | yes   | **better** — native `<dialog>`, cancel focused first                     |
| Inline `[[img:file\|s\|m\|l]]` in prompt, answer, options | yes   | yes (editor buttons for prompt/answer/options)                           |
| Media import: downscale ≤2560, WebP, SHA-256 dedupe       | yes   | yes                                                                      |
| Image loading without layout jumps                        | yes   | yes — reserved `max-height`, object-fit                                  |
| Stage wallpaper + dim (scrim floor)                       | yes   | yes, mirrored to the projector                                           |
| Compact schema 2 JSON, deterministic keys                 | yes   | yes                                                                      |
| Portable `data/` beside the executable                    | yes   | yes                                                                      |
| Atomic writes, temp cleanup, `.bak` rollback              | yes   | yes                                                                      |
| Safe joins and quiz-id sanitisation                       | yes   | yes                                                                      |
| `.justquiz` export/import                                 | yes   | yes — compatible manifest, zip-slip, magic + decode checks, staged media |
| Read the current Godot `data/quizzes/` layout             | yes   | yes (same schema and layout)                                             |
| Older flat `data/*.json` migration                        | yes   | **dropped** — see below                                                  |
| Settings + active session survive restart                 | yes   | yes                                                                      |
| Web build persistence                                     | n/a   | **better** — IndexedDB adapter                                           |

## Presentation & operations

| Feature                                       | Godot                             | MeowQuiz                                                       |
| --------------------------------------------- | --------------------------------- | -------------------------------------------------------------- |
| Projector board, question, reveal, results    | experimental (export build blank) | **better** — native Tauri window, verified in browser E2E      |
| Projector has no host controls                | yes                               | yes                                                            |
| Open projector at any moment                  | limited                           | **better** — late join, board/question/reveal/pick/results     |
| Projector recovery after host reload          | n/a                               | **better** — session resume + host epoch latch                 |
| Second operator tab cannot hijack projector   | n/a                               | **better** — heartbeat + lease                                 |
| Fullscreen on projector                       | yes                               | yes (button, native fullscreen in Tauri)                       |
| Fullscreen operator (`F11` / `Alt+Enter`)     | yes                               | yes (button + shortcuts; native in Tauri)                      |
| Theme dark/light/auto, pre-paint              | yes                               | **better** — `/theme-init.js`, no white flash                  |
| Reduced motion                                | yes                               | yes                                                            |
| 44 px targets, focus rings, keyboard          | yes                               | yes                                                            |
| axe / WCAG AA at three viewports × two themes | n/a                               | **better** — automated Playwright + axe matrix                 |
| Offline, no CDN, strict CSP                   | n/a                               | **better** — `_headers`, CSP test server, remote-request guard |
| XSS-safe text                                 | Godot labels                      | **better** — React escaping proven with payload E2E            |

## Settings matrix (Godot `AppSettings` → MeowQuiz)

| Setting                           | Godot            | MeowQuiz                                                                                        |
| --------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `theme_mode`                      | auto/dark/light  | yes                                                                                             |
| `team_count`                      | 2–5              | yes                                                                                             |
| `reduced_motion`                  | yes              | yes                                                                                             |
| `background_image`                | yes              | yes                                                                                             |
| `background_dim`                  | 0–0.85           | yes, floored at 0.5 for contrast                                                                |
| `fullscreen`                      | yes              | yes (`F11`, `Alt+Enter`)                                                                        |
| `presenter_fullscreen`            | yes              | yes                                                                                             |
| `presenter_screen`                | monitor index    | **dropped** — native window can be moved; fullscreen opens on the current monitor               |
| `last_quiz_id`                    | yes              | yes                                                                                             |
| `accent` custom                   | yes              | **dropped** — one curated amber, every state AA-tested                                          |
| `background` custom colour        | yes              | **dropped** — theme modes + wallpaper replace arbitrary canvas colour                           |
| `panel_opacity`                   | yes              | **dropped** — DESIGN bans translucent/frosted panels; opaque cards stay readable over wallpaper |
| `ui_scale`                        | 0.8–1.4          | **dropped** — browser zoom / OS scaling is native and sharper                                   |
| `window_position` / `window_size` | yes              | **dropped** — the OS/Tauri window manager owns geometry                                         |
| `presenter_enabled`               | removed in Godot | n/a                                                                                             |

## Deliberately dropped, with reasons

- **Custom accent / arbitrary background colour**: the Godot build nudged
  custom colours to reach contrast. Shipping one tested amber palette removes an
  entire class of accessibility regressions; the wallpaper already provides
  personalisation.
- **Panel opacity**: Quiet Stage explicitly forbids glassmorphism. Opaque
  panels plus a floored dim overlay are clearer on a projector.
- **UI scale / window geometry**: browsers and Tauri already scale and remember
  windows; duplicating that in CSS caused the Godot pain this rewrite removes.
- **Flat `./data/*.json` legacy migration**: the frozen build already writes
  `data/quizzes/<id>.json`, which MeowQuiz reads directly. Only pre-quizzes
  layouts would need a one-off converter; not worth the permanent surface.
- **Godot's texture LRU cache and benchmarks**: replaced by browser object URLs
  and IndexedDB/Tauri reads; no cache invalidation code to maintain.

## Verification

A feature is only "yes" above when a command proves it:

```bash
bun run check        # tokens, tsc, Oxlint/Oxfmt, colour/determinism guards
bun test src         # rules, contracts, storage, bundles, latch (77 tests)
bun run build        # production web build
bunx playwright test # 29 two-window / axe / CSP / media / resume tests
cargo test --manifest-path src-tauri/Cargo.toml   # 4 Rust storage tests
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
```
