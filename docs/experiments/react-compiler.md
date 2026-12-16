# React Compiler experiment (high-churn screens)

Date: 2026-12-16. Branch: `exp/react-compiler` (from `origin/main` at `84d4fc1`).
Scope: evaluate React Compiler on editor typing, team dialog rename/score churn, board,
and Arena, and compare it with targeted manual isolation. No React Compiler is kept in
the branch.

## Decision

**Reject React Compiler for now; keep the targeted isolation changes.**

- `babel-plugin-react-compiler@1.0.0` is release-age eligible: published
  `2025-10-07T19:19:01.781Z` (434.75 days old at experiment time), well past the
  `604800` second (7 day) `bunfig.toml` `minimumReleaseAge`. Exact version is pinned.
- It is build-compatible with Vite+ 1.8.0, `@vitejs/plugin-react@5.0.4` and React 19.3.1:
  `react()` recognizes the string plugin name `"babel-plugin-react-compiler"` and injects
  the React 19 `react/compiler-runtime` dependency. Build and targeted editor/team E2E
  passed.
- It **violates the documented first-load JS budget** in `docs/PERFORMANCE.md`: main +
  base (`main` + `play` chunks) raw size rose from `389.32 kB` to `417.70 kB`, above the
  `400 kB` limit. It also reports rule/diagnostic bailouts (40 compile errors across 18
  files), including refs mutated during render and a disabled hooks-rule suppression.
- It gives no measurable Arena win, and the targeted changes are smaller, faster on the
  main high-churn workflow, and stay under budget:

| Change measured (dev render counts) | Baseline | Compiler `1.0.0` | Targeted isolation |
| ----------------------------------- | -------: | ---------------: | -----------------: |
| Editor: 30 typed characters         |     5910 |             3180 |               3180 |
| Team dialog: 30 rename characters   |     4530 |             2430 |                 60 |
| Team dialog: 10 `+100` score clicks |     2860 |             1741 |               1461 |
| Board: open a tile (2 commits)      |       92 |               70 |                 65 |
| Arena viewer: 20 state frames       |       62 |               63 |                 62 |

Counts are rendered function-component instances observed with the React DevTools
`onCommitFiberRoot` hook (`fiber.flags & PerformedWork`), clearing the bit after each
commit so untouched memoized siblings do not accumulate. Workflows use a headless
Chromium Playwright page against Vite dev (React development build):

- Editor: open demo quiz, clear question 0, type 30 chars with `pressSequentially`.
- Team dialog: start a 12-team game, open the dialog, edit the first team name, type
  30 chars; score workflow clicks `+100` ten times.
- Board: open tile `0-0` from a fresh two-team game.
- Arena: connected dev flags, viewer `/arena?viewer=ABCDEFGH`, mocked viewer API and
  WebSocket state frames (20 ticks).

Bundle bytes use `vp build` (kB, raw / gzip):

| Build              |           main |  base (`play`) | main + base raw |        editor | Budget                    |
| ------------------ | -------------: | -------------: | --------------: | ------------: | ------------------------- |
| Baseline           | 101.70 / 31.41 | 287.62 / 91.14 |          389.32 | 35.01 / 10.75 | pass                      |
| Compiler candidate | 117.43 / 38.51 | 300.27 / 96.10 |          417.70 | 36.03 / 11.26 | **fail (+17.70 kB)**      |
| Final targeted     | 102.28 / 31.60 | 287.65 / 91.16 |          389.93 | 35.01 / 10.75 | pass (+10.07 kB headroom) |

Exact final `main + play` byte total is `389,943` bytes (`102,288 + 287,655`) vs
`389,334` baseline; the targeted code costs `+609 B` raw on first load. The previous
connected-product note in `docs/PERFORMANCE.md` says to keep first-load JS (main + base)
under 400 kB raw; the editor stays lazy.

## Compiler diagnostics

Captured by running Babel with `babel-plugin-react-compiler` and its `logger` over all
120 `src/` files (no test files):

- `CompileSuccess`: 102, `CompileError`: 40, `CompileDiagnostic`: 0, `CompileSkip`: 0.
- All 40 errors are optimization bailouts; `vp build` still succeeds because the compiler
  skips unsupported functions. Representative reasons/files:
  - try/finally, try/catch throws, value blocks in try/catch, `??=` and dynamic imports:
    `src/ui/screens/editor.tsx`, `src/ui/operator.tsx`, `src/ui/arena/index.tsx`,
    `src/ui/arena/setup.tsx`, `src/ui/arena/results.tsx`, `src/ui/library/library-panel.tsx`.
  - refs mutated during render: `src/ui/components.tsx:236,241`,
    `src/ui/navigation-react.ts:42`, `src/ui/screens/question.tsx:56`,
    `src/ui/screens/verdict.tsx:80`.
  - existing manual memoization not preserved: `src/ui/library/library-shell.tsx`.
  - disabled React rules suppression: `src/ui/screens/settings.tsx:314`.
- Only one function in `editor.tsx` compiled; the main `Editor` component bailed out.
- Arena's `Room`/live path still re-rendered `Room`/`Live`/`Countdown` (62 vs 63 across
  20 frames); the compiler has no useful effect there without fixing those bailouts.

The compiler's render reduction came mostly from auto-memoizing leaf components such as
`Icon`; the targeted work applies that where it is cheap and fixes state locality where
the compiler did not.

## Implemented targeted isolation

1. **Team row rename state (`src/ui/team-dialog.tsx`)** — extract `TeamManageRow` and keep
   `draft` and validation `error` inside the row. The parent only tracks `editingId` at
   start/finish, so typing no longer rerenders the whole 12-team dialog. DOM structure,
   validation, archived rows, focus and tests are unchanged. Team rename typing renders
   dropped `4530 -> 60` components for 30 chars.
2. **Pure leaf memoization and Board grid isolation**:
   - `Icon` (`src/ui/icons.tsx`) and `TeamDot` (`src/ui/components.tsx`) are pure
     presentational components and are wrapped in `memo`; this removes thousands of
     repeated SVG/dot renders from editor and dialog churn without memoizing stateful
     parents.
   - `BoardGrid` (`src/ui/screens/board.tsx`) is memoized on `themes`, an exact
     answered-keys key, and a stable `onOpen` wrapper whose latest callback is kept in a
     ref (`useLayoutEffect`). Score-only HostApp bumps skip the grid while `Board` still
     rerenders its rail/scoreboard as needed. `useLanguage()` inside `BoardGrid` keeps
     tile aria-labels reactive; the first full E2E run caught stale Russian labels after
     a runtime language switch, and the fix was verified by that spec.
   - Board score bumps skip `BoardGrid` (verified by targeted hook count), while the tile
     open workflow's component renders dropped `92 -> 65`.

## Commands / verification

- Release check: npm registry metadata for `babel-plugin-react-compiler` (stable `latest`
  1.0.0, publish timestamp above).
- Baseline and final builds: `bun run build` -> pass, `dist/` no-synthetic guard clean;
  final production build `VITE_MQ_OPEN=1 bun run build:production` -> pass,
  `dist/` no-synthetic guard clean.
- Compiler candidate: `bun add --dev --exact babel-plugin-react-compiler@1.0.0`,
  `react({ babel: { plugins: ["babel-plugin-react-compiler"] } })`, `bun run build`,
  targeted `bunx playwright test e2e/editor.spec.ts e2e/dynamic-teams.spec.ts`
  (10 passed); reverted package/lock/config after measuring.
- Full unit suite: `bun run test` -> 1026 pass, 0 fail, 24366 expect calls across 91
  files.
- `bun run check`: `tokens` and `typecheck` pass; `vp check --deny-warnings` fails only on
  the pre-existing untouched `docs/CONNECTED-OAUTH.md` formatting issue (same failure on
  baseline); `bun run guards` all pass.
- Offline E2E: full suite -> 214 passed.
- Connected E2E: `bun run e2e:connected` -> 36 passed, 4 skipped (screenshot-only),
  including the 9 Arena specs.

### Verification log (final branch)

```text
bun run build
  built in 144ms, sw.js: meowquiz-ae1491dbef06, 19 files precached
  no-synthetic guard (offline): dist/ is clean

VITE_MQ_OPEN=1 bun run build:production
  built in 565ms, sw.js: meowquiz-5fc8cab0ffc2, 42 files precached
  no-synthetic guard (production): dist/ is clean

bun run check
  tokens.gen.css written (2022 bytes)
  tsc --noEmit (all 5 configs) passed
  vp check --deny-warnings: docs/CONNECTED-OAUTH.md formatting only
  bun run guards: colours/determinism/disables/erasure/i18n/tsconfig all pass

bun run test
  1026 pass, 0 fail, 24366 expect() calls, 91 files, 147.72s

bunx playwright test (offline, port 4174 due another worktree holding 4173)
  first run: 213 passed, 1 failed (i18n stale BoardGrid language labels)
  fix: BoardGrid calls useLanguage()
  targeted rerun: 1 passed
  full rerun: 214 passed (2.7m)

bun run e2e:connected
  36 passed, 4 skipped (screenshots), 2.4m
```

## What was not kept

- No `babel-plugin-react-compiler` dependency, lock entry or Vite config change remains
  on the branch.
- No compiler-generated annotation mode or scoped allowlist was kept; the budget and
  bailout evidence favors targeted isolation for these screens.
