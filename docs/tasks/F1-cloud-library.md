# F1 — Cloud library (vertical slice)

**Status:** review (PR #32). Spec: `meowverse-design/2026-12-08-cloud-library-contracts.md` (Review round 2 R1-R12 win).

## Owned files

- `library/**` except `library/lifecycle/**` (F2): Worker, BFF (`library/bff/**`), store port + D1 store, schema, wrangler configs.
- `src/core/content-hash.ts`, `src/contracts/library.ts`, `src/services/{library,library-sync,library-spaces,library-api,scoped-storage}.ts`.
- `src/ui/library/**`, `src/styles/library.css`, hooks in `src/ui/operator.tsx`, `src/ui/screens/editor.tsx`, `src/viewer-main.tsx`; `library.*` i18n keys.
- `rooms/entry.staging.ts`, `rooms/verifier.ts` (flagged cookie principal only).
- `e2e-library/**`, `playwright.library.config.ts`, `tools/{build-library,library-e2e-api}.ts`, `docs/LIBRARY-DEPLOY.md`.

## Acceptance

- `bun run check`, `bun run test`, `bun run build` (flags off: guard clean), `bun test ./library/`.
- `bun run library:e2e`: the 10-step journey (step 8 = restore-as-new-revision until the rooms integration).
- Flag `VITE_MQ_LIBRARY` off by default; nothing is deployed from this PR.

## Not in F1

F2 lifecycle receivers, rooms R11 (`erased`/`revoked_before`), cookie-principal client wiring, "start connected game from revision n", rate limiting, idle-expiry cleanup.
