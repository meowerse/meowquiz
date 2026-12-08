# R1 — Connected room foundation

**Status:** in review (branch `feat/connected-room-foundation`).

Spec: `meowverse-design/2026-12-08-connected-room-contracts.md` (§2 contracts, §3 the 27
acceptance scenarios, §4 task breakdown). Foundation only: server, data, wire protocol and
tests. No UI, client transports, media, real Auth SDK or benchmark.

## Owned files

- `src/core/session.ts` (`lastUndo` persistence only), `src/core/commands.ts` (+ tests)
- `docs/SAVE_FORMAT.md` (one line), this card
- `rooms/**` (own `tsconfig.json`, `wrangler.jsonc`; the only place `zod`/`hono` are imported)
- `package.json` / `bun.lock`: exact pins for `zod`, `hono`, `@cloudflare/workers-types`, `wrangler`

## Not touched

`src/ui/**`, `src/sync/**`, `src/contracts/**`, `src/services/**`, `e2e/**`.

## Acceptance

`bun run check`, `bun run test`, `bun run build`, `bun run rooms:e2e` green; the offline main
bundle contains no zod/hono. Scenario -> test table lives in the PR body.

## Deferred

All UI, client transports and outbox, `operator.tsx` on `applyCommand`, real Auth SDK verifier,
reveal-gated media, per-display views, viewer benchmark, production hostname and deploy.
