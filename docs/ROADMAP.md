# MeowQuiz — Roadmap

State lives here, not in chat. Every feature wave is a set of closed task cards
in [`docs/tasks/`](tasks/), split into **disjoint file slices** and delegated to
`builder` subagents. The orchestrator integrates, runs one `reviewer` pass and
one full gate.

## Shipped

| Version | Capability                                                                                                                   | Evidence                   |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 0.1     | Web port: board, questions, scoring, editor, `.justquiz`, persistence                                                        | `bun test src`, Playwright |
| 0.2     | Mint brand, guarded custom colours, caret media, lightbox, GUI subsystem                                                     | PR #5, 96 unit + 40 e2e    |
| 0.3     | Split host cockpit, clean projector stage, docked verdict, monitors, portable backup, settings redesign, Godot legacy import | cards T1–T7, this PR       |

### 0.3 — cards

- [T1 Monitors and presence](tasks/T1-monitors-and-presence.md) — shipped
- [T2 Projector stage](tasks/T2-projector-stage.md) — shipped
- [T3 Split host cockpit](tasks/T3-split-host-cockpit.md) — shipped
- [T4 Settings UX](tasks/T4-settings-ux.md) — shipped
- [T5 Editor and cache](tasks/T5-editor-and-cache.md) — shipped
- [T6 E2E and portability](tasks/T6-e2e-and-portability.md) — shipped
- [T7 Godot legacy import](tasks/T7-godot-legacy-import.md) — shipped

## Next

| Priority | Slice                           | Notes                                                                  |
| -------- | ------------------------------- | ---------------------------------------------------------------------- |
| P1       | Monitor picker polish           | Remember last monitor, live “move projector here” when displays change |
| P1       | Editor drag-and-drop media      | Needs Tauri file-drop events; file picker stays the fallback           |
| P2       | Presenter notes per question    | Optional host-only field in the quiz schema (bump schema)              |
| P2       | Quiz timer                      | Per-question countdown on the projector, host-controlled               |
| P3       | macOS/Linux release builds      | Signing, notarisation and CI matrix                                    |
| P3       | Web deploy to `quiz.alxnko.dev` | Needs domain access                                                    |

## Rules

1. One coherent capability per branch/PR.
2. One task card = one owner = disjoint files. Never two builders on one file.
3. No `src/` edits in a planning session; plan in `docs/`, then dispatch.
4. A card is done only when its slice tests pass **and** the integrated gate is
   green: `bun run check`, `bun test src`, `bun run build`, `bunx playwright test`,
   `cargo test`, `cargo fmt --check`.
5. New state goes into this file and the card, never only into chat history.
