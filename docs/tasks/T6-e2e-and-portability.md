# T6 — E2E and portability

**Status:** shipped in 0.3.

## Owned files

- `e2e/game.spec.ts`, `e2e/full-game.spec.ts`, `e2e/matrix.spec.ts`,
  `e2e/settings.spec.ts`, `e2e/split.spec.ts`, `e2e/portable.spec.ts`
- `docs/PARITY.md`, `docs/ROADMAP.md`, `docs/tasks/**`

## Delivered

- Split-mode coverage: cockpit, private answer, reveal state, verdict bar,
  full-bleed projector verdict, host rail, close→single-screen.
- Projector chrome coverage: brand only while waiting; no title/topbar on a live
  question; board keeps the title.
- Portable backup round trip and rejection path.
- Updated matrix assertions for the docked operator verdict.

## Acceptance

- `bunx playwright test` green (unit + two-window + axe + CSP + media).
- `bun run check`, `bun test src`, `bun run build` green.
- `cargo test`, `cargo fmt --check` green.
