# T9 — Release verification

**Status:** shipped in 0.4.

## Owned files

- `.github/workflows/ci.yml`
- `tools/bench.ts`, `package.json`
- `docs/PERFORMANCE.md`, `docs/PARITY.md`, release artifacts

## Delivered

- Cross-platform CI: existing Windows `rust` job plus macOS `web-cross` (Linux is covered by `web`)
  (check, unit, build) and `rust-cross` (fmt, tests) jobs with Linux WebKit
  dependencies.
- `bun run bench`: 200-quiz listing, palette resolution, legacy migration,
  backup export/restore and storage measurement.
- Full local gate on the final tree, native UIA checks, portable-run check and
  the rebuilt 0.4.0 installer.

## Acceptance

- `bun run check`, `bun test src`, `bun run build`, `bunx playwright test`,
  `cargo test`, `cargo fmt --check` all green.
- CI green for web, rust and cross-platform jobs.
- Benchmarks recorded in `docs/PERFORMANCE.md`.

## Not covered

- Signed macOS/Linux binaries and physical hardware placement.
- Web deployment (domain access).
