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

| Setting                           | Godot            | MeowQuiz                                                                                        |
| --------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `theme_mode`                      | auto/dark/light  | yes                                                                                             |
| `team_count`                      | 2–5              | yes                                                                                             |
| `reduced_motion`                  | yes              | yes                                                                                             |
| `background_image`                | yes              | yes                                                                                             |
| `background_dim`                  | 0–0.85           | yes, floored at 0.5 for contrast                                                                |
| `fullscreen`                      | yes              | yes (`F11`, `Alt+Enter`)                                                                        |
| `presenter_fullscreen`            | yes              | yes — default on, but a single-screen laptop stays windowed                                     |
| `presenter_screen`                | monitor index    | yes — `-1` auto (first secondary), explicit monitor picker in settings                          |
| Legacy `{"color": {r,g,b}}`       | yes              | yes — converted to a guarded custom canvas on first load                                        |
| Legacy flat `settings` (no ext)   | yes              | yes — imported once and archived to `_legacy_backup/`                                           |
| `last_quiz_id`                    | yes              | yes                                                                                             |
| `accent` custom                   | yes              | yes — optional, guarded to keep ink/links/focus AA on any canvas                                |
| `background` custom colour        | yes              | yes — optional, derives surface/text/muted with contrast checks                                 |
| `panel_opacity`                   | yes              | **dropped** — DESIGN bans translucent/frosted panels; opaque cards stay readable over wallpaper |
| `presenter_scale`                 | 0.8–2.0          | **dropped** — projector type uses responsive `clamp()`; no separate scale slider                |
| `ui_scale`                        | 0.8–1.4          | **dropped** — browser zoom / OS scaling is native and sharper                                   |
| Drag an image onto settings       | yes              | **dropped** — use «Загрузить»; native file drop is not exposed by the webview                   |
| Storage stats panel               | yes              | **dropped** — «Папка данных» opens the portable root directly                                   |
| `window_position` / `window_size` | yes              | **dropped** — the OS/Tauri window manager owns geometry                                         |
| Settings reset                    | yes              | yes — confirmed reset restores defaults and removes the wallpaper                               |
| `presenter_enabled`               | removed in Godot | n/a                                                                                             |

## Deliberately dropped, with reasons

- **Custom colours are supported, not dropped**: settings expose accent, canvas
  and focus colours. `src/core/palette.ts` derives ink, links, controls and focus
  from the chosen canvas and nudges each one until it clears its AA/UI floor, so
  arbitrary input cannot produce unreadable chrome. Wallpapers keep their floored
  dim overlay.
- **Panel opacity**: Quiet Stage explicitly forbids glassmorphism. Opaque
  panels plus a floored dim overlay are clearer on a projector.
- **UI scale / window geometry**: UI scale comes from browser/OS zoom; window
  geometry is OS-managed and not persisted by 0.3.0 (no state plugin).
- **Projector scale slider**: the projector uses the same responsive type scale
  as the operator, clamped per viewport, so a separate 80–200% slider is gone.
- **Drag-and-drop import**: file pickers cover the same path on web and desktop;
  webview file drops would need Tauri event plumbing for no gameplay benefit.
- **Storage stats panel**: the portable root is one click away in «Папка данных»;
  a cached count panel would go stale after every save.
- **Flat `./data/*.json` legacy migration is supported**: MeowQuiz scans the
  data root on startup, converts Godot's flat array/dict quiz shapes (and the
  extension-less legacy `settings`) into canonical schema 2, keeps
  `media/<id>/` beside the quiz, never overwrites a newer quiz, and archives the
  migrated source to `_legacy_backup/`. A single old JSON can also be imported
  from the editor; quizzes with inline images must be copied as a whole `data/`
  folder. Unit tests cover array, dict, settings, media, corrupt and
  already-existing cases; Playwright covers the browser path.
- **Godot's texture LRU cache and benchmarks**: replaced by browser object URLs
  and IndexedDB/Tauri reads; no cache invalidation code to maintain.

## Verification

A feature is only "yes" above when a command proves it:

```bash
bun run check        # tokens, tsc, Oxlint/Oxfmt, colour/determinism guards
bun test src         # rules, contracts, storage, legacy import, backup, media cache, bundles, latch (114 tests)
bun run build        # production web build
bunx playwright test # 48 two-window / split cockpit / legacy / axe / CSP / media / keyboard tests
cargo test --manifest-path src-tauri/Cargo.toml   # 5 Rust tests (storage, monitors, atomic writes)
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
```
