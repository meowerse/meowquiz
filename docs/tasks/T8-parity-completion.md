# T8 — Parity completion

**Status:** shipped in 0.4.

## Owned files

- `src/core/settings.ts`, `src/core/quiz.ts`, `src/core/session.ts`,
  `src/contracts/session.ts`, `src/contracts/sync.ts`, `src/sync/protocol.ts`
- `src/ui/screens/menu.tsx`, `question.tsx`, `viewer.tsx`, `editor.tsx`
- `src/ui/operator.tsx`, `src/services/stats.ts`, `src/services/shell.ts`
- `src-tauri/src/storage.rs`, `tauri.conf.json`

## Delivered

- All previously dropped Godot settings: panel opacity (55–100%), projector
  scale (80–200%), UI scale (80–140%), window geometry persistence,
  drag-and-drop wallpaper, storage stats panel.
- Per-question presenter notes: optional `notes` on text and choice questions,
  edited in the editor, shown only in the host card/answer panel, never in the
  audience payload.
- Host-controlled timer: 30–300 s, start/pause/resume/reset, mirrored countdown
  on the projector, persisted with the open question.
- Drag-and-drop images: settings preview dropzone (HTML5 drop enabled in the
  native window) and editor drop at the last focused field.
- Godot `user://justgame` import on native startup, non-overwriting, including
  `user://justgame_data`; media, backgrounds and settings included.
- Monitor “move to selected monitor” action and refreshed monitor list.

## Acceptance

- `bun test src`: settings normalisation/serialisation, timer transitions,
  notes round trip and audience redaction, stats, view protocol v4.
- `e2e/parity.spec.ts`: sliders persist and mirror, timer runs on both screens,
  notes stay host-only, wallpaper/editor drag-and-drop, stats panel.
- `cargo test`: geometry clamp, Godot project copy without overwrite.
- `bun run bench` records the new startup costs.
