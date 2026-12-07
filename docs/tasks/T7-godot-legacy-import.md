# T7 — Godot legacy import

**Status:** shipped in 0.3.

## Owned files

- `src/services/legacy.ts` (+ test)
- `src/contracts/storage.ts`, `src/services/memory.ts`,
  `src/services/browser-storage.ts`, `src/services/storage.ts`
- `src-tauri/src/storage.rs` (`list_root`)
- `src/core/settings.ts` (legacy colour object, `presenter_screen`)
- `src/ui/operator.tsx`, `src/ui/screens/editor.tsx`

## Delivered

- Startup migration of flat Godot data: array quizzes
  `[version, [theme, q…]]`, dict quizzes without `schema`, legacy numeric
  question types, and pretty schema-2 files, all rewritten as compact canonical
  schema 2 (sorted keys, one line).
- Legacy extension-less `settings` and `{"color": {r,g,b}}` imported once;
  `presenter_screen` maps to `presenterMonitor`.
- Never overwrites a newer quiz, never rewrites corrupt or invalid JSON; the
  flat source moves to `_legacy_backup/` only after the converted file is
  written. Media stays under `media/<id>/` (and is copied only when the id is
  sanitised differently).
- Editor import accepts a single old `.json` (with a clear message when inline
  images need the full `data/` folder).
- Storage adapters gained a root-only `listRoot` (Tauri `list_root`, IndexedDB
  and memory equivalents), not a traversal-capable listing.

## Acceptance

- `bun test src/services/legacy.test.ts`: array/dict conversion, media
  preservation, settings migration, idempotence, no overwrite, corrupt/invalid
  files untouched, editor import, media copied before the quiz write with a
  retry after a failed copy, and sanitised `quizzes/` ids moving their media.
- `bun test src/services/bundles.test.ts`: `.justquiz` entry-count guard rejects
  a bomb before decompression.
- `e2e/legacy.spec.ts`: browser IndexedDB flat files imported on reload, notice,
  archive key, light theme, playable quiz; editor import of a single JSON.
- Media tokens survive the rewrite; old `.justquiz` bundles continue to import.
