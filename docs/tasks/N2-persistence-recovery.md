# N2 — Persistence race and editor recovery fixes

Branch: `feat/navigation-persistence`; bounded worker, independent review owned by coordinator.

Owned files: storage contract/adapters, persistence/save queue, session reader, library rename,
backup restore, promotion persistence, editor, settings scope wiring, navigation/operator,
RU/EN strings, focused unit/Playwright specs and persistence docs.

Read files: `docs/SAVE_FORMAT.md`, `docs/OFFLINE.md`, `src/services/persistence.ts`,
`src/services/save-queue.ts`, `src/ui/screens/editor.tsx` (plus required integration audit).

Acceptance: transactional browser CAS; equal stamps first-wins; versioned deletion tombstones;
old open copies cannot resurrect deleted/finished games; new games/restarts work; editor local
autosave, explicit recovery/discard, retry status and exact-content draft clearing; Back from a
restored game asks and preserves progress.

Slice tests: persistence, save-queue, editor-drafts, backup, library and promotion unit tests;
chromium navigation, persistence and resume specs. Complete final gate once on committed tip:
`bun run check`, `bun test src ./library/ ./tools/`, production build, the three chromium specs.
All heavy commands use nice 19 / ionice class 3, Playwright two workers.

Out of scope: persistent random quiz refs (public-library batch); compact checkpoint/journal;
unrelated UI. Desktop cross-process CAS is explicitly unsupported. Parent dispatches reviewer.
