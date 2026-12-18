# Dependency and CI security

Audit date: 2026-12-16. Scope: `package.json`, `bun.lock`, `bunfig.toml`, `.github/workflows/ci.yml`, and the installed JavaScript dependency tree.

## Policy

- Exact dependency pins in `package.json` (`bunfig.toml` `[install] exact = true`) and CI installs with `bun install --frozen-lockfile`.
- New versions must be at least 7 days old (`minimumReleaseAge = 604800` in `bunfig.toml`). Security fixes are still selected from versions that satisfy the cooldown; if no eligible version exists, the advisory is tracked here instead of bypassing the policy.
- GitHub Actions are pinned to full commit SHAs with the release tag in a comment. Workflow permissions stay read-only and job-scoped; `actions/checkout` sets `persist-credentials: false`.
- `trustedDependencies` stays empty. Bun blocks lifecycle scripts from `esbuild` and `workerd` during install; that is intentional and unchanged.

## Audit results

### Before remediation

- `osv-scanner 2.7.0 scan source -L bun.lock`: 1 vulnerable package, `ws@8.21.0`, advisory `GHSA-37g9-w4hg-h9qr` / `CVE-2026-140009`, CVSS 7.5 high.
- `bun audit --json`: same `ws` high advisory.
- `knip 6.56.0`: no unlisted imports. One unused devDependency reported, `wrangler`; it is invoked by `rooms/e2e.test.ts` through `wrangler dev` and by the deployment notes, so it stays. The unresolved import `e2e/offline-update.spec.ts` -> `tools/serve-dist.ts` is a spawned file path in a string, not a packaged import.
- `gitleaks 8.30.1 detect --no-git --redact`: no leaks found.
- `actionlint 1.7.12`: one warning, shellcheck `SC2046` in the macOS unit-test step of `web-cross`.
- `zizmor 1.33.1`: unpinned `uses:` references, missing `persist-credentials: false`, and a template-expansion warning in the Linux apt cache step.

### After remediation

- `osv-scanner 2.7.0 scan source -L bun.lock`: 0 vulnerable packages.
- `bun audit`: exit 0, `{}`.
- `actionlint 1.7.12 .github/workflows/ci.yml`: exit 0.
- `zizmor 1.33.1 .github/workflows/ci.yml`: no findings.
- `bun install --frozen-lockfile`: succeeds with the committed lockfile.
- `gitleaks 8.30.1 detect --no-git --redact`: no leaks found.

## Dependency changes

Only the dev/CLI Cloudflare toolchain moved:

- `wrangler`: `4.169.1` -> `4.172.1` (published 2026-12-08, satisfies the 7-day cooldown). Deploy scripts (scripts/deploy-production.sh, scripts/deploy.sh) and docs/LIBRARY-DEPLOY.md are aligned to the same 4.172.1 pin.
- Transitive: `miniflare` `5.20261127.1-beta` -> `5.20261207.1`, `workerd` `1.20261127.1` -> `1.20261207.1`, `@cloudflare/workers-utils` `0.59.0` -> `0.63.0`, added `@types/ws@8.5.10`, `miniflare`-scoped `@cloudflare/workers-types@5.20261207.1` and `zod@4.6.6`.
- `ws`: vulnerable `8.21.0` removed. The lockfile now resolves a single `ws@8.23.1` (miniflare and `@vitest/browser`); `8.23.1` contains the fix for `GHSA-37g9-w4hg-h9qr` (fixed in `8.23.0`).
- Production dependencies are unchanged: `fflate@0.8.3`, `react@19.3.1`, `react-dom@19.3.1`.

## Advisory classification and reachability

- `GHSA-37g9-w4hg-h9qr` / `CVE-2026-140009` (`ws` >=8.0.0 <8.23.0): unbounded automatic Pong buffering from Ping frames allows memory-exhaustion DoS by a malicious peer.
- Reachability: development/CLI only, through `wrangler` -> `miniflare` -> `ws`. No application source imports `ws`, and it is not part of the browser bundle or the deployed Cloudflare Worker runtime. The local exposure was `wrangler dev` used by `rooms/e2e.test.ts` and local CLI/deploy usage, where a malicious peer would have to reach the local dev server. Production Workers use the platform WebSocket implementation rather than Node `ws`.
- Disposition: fixed by upgrading `wrangler` to an eligible patched version. No open OSV or `bun audit` advisories remain.

## Newer versions probed (not applied unless noted)

Probes used `npm view <package> version` and release timestamps on 2026-12-16:

- `fflate` 0.8.3 -> 0.8.4 (2026-12-07, patch, eligible): no advisory; not applied to keep this change security-scoped.
- `react` / `react-dom` 19.3.1: already latest.
- `@axe-core/playwright` 4.14.0 -> 4.14.1 (2026-11-24, patch, eligible): no advisory; not applied.
- `@playwright/test` 1.65.1 -> 1.65.2 (2026-12-01, patch, eligible); 1.66.0 (2026-12-10 19:55 UTC) is inside the cooldown until 2026-12-17 19:55 UTC: no advisory; not changed.
- `@types/react` 19.1.0 -> 19.3.3 (2026-11-25, eligible); 19.3.4 (2026-12-14) is inside the cooldown until 2026-12-21: no advisory; not changed.
- `@types/react-dom` 19.1.0 -> 19.3.0 (2026-09-09, eligible): no advisory; not changed.
- `@vitejs/plugin-react` 5.0.4 -> 6.3.1 (2026-12-02): major bump, no advisory; not bumped.
- `hono` 4.13.23 -> 4.13.27 (2026-12-14, inside the cooldown until 2026-12-21): dev dependency, no advisory; not changed.
- `@cloudflare/workers-types` 5.20261129.1 -> 5.20261214.1 (2026-12-14, inside the cooldown until 2026-12-21): no advisory; not changed.
- `vite-plus` 1.8.0 -> 1.10.0 (2026-12-09, eligible); 1.11.0 (2026-12-16, inside the cooldown until 2026-12-23): no advisory; not changed.
- `typescript` 7.0.2, `zod` 4.6.7, `@types/bun` 1.4.5: already latest.
- `wrangler` 4.172.1 was selected because it is the newest eligible version that carries the `ws` fix (`4.173.0`/`4.173.1` published 2026-12-10 are inside the cooldown until 2026-12-17; `4.174.0` published 2026-12-16 is inside the cooldown until 2026-12-23).
- `ws` 8.23.1 is fixed and pinned transitively by `miniflare`; `8.23.2`/`8.23.3` are newer but `8.23.1` has no open advisory.
- `three` is not present in `package.json` or `bun.lock`; nothing to update.

## CI workflow posture

- Every action reference is pinned to a full commit SHA: `actions/checkout` `3d3c42e5aac5ba805825da76410c181273ba90b1` (v7), `oven-sh/setup-bun` `0c5077e51419868618aeaa5fe8019c62421857d6` (v2), `actions/cache` `55cc8345863c7cc4c66a329aec7e433d2d1c52a9` (v6), `actions/upload-artifact` `ea165f8d65b6e75b540449e92b4886f43607fa02` (v4.6.2), `actions/download-artifact` `d3f86a106a0bac45b974a628896c90dbdf5c8093` (v4.3.0), `dtolnay/rust-toolchain` `e3de266d830a87de7ef0d2a8fd0427848d6e58f1` (`stable` branch snapshot), `Swatinem/rust-cache` `d1527c8f67ef9af357290475d4af4b0fab8f12e0` (v2).
- All 10 `actions/checkout` steps set `persist-credentials: false`.
- Workflow default permissions are `contents: read`; only the `changes` job adds `pull-requests: read` to list PR files. The only token referenced is the read-only `github.token` used by that job. No production secrets or write tokens are used in any job.
- Concurrency remains one group per ref with `cancel-in-progress` only outside `main`; pushes to `main` and manual runs on `main` are not cancelled, while manual runs on branches are cancellable by newer branch runs.
- Bun dependency caches: every Bun job that runs `bun install`/tests restores `~/.bun/install/cache` with an exact key over `bun.lock`, `package.json` and `bunfig.toml` (OS-scoped, with an OS-only restore fallback) and still runs `bun install --frozen-lockfile`; the lightweight `web` aggregate job only runs the standalone `tools/ci-inventory.ts verdict` on Bun built-ins and intentionally skips cache/install. The Playwright Chromium headless shell cache (`~/.cache/ms-playwright`, keyed by runner OS and the exact Playwright version in `package.json`), Linux webview `.deb` files (keyed by runner image) and PR cache scoping are unchanged. `web-build` uploads the offline `dist/` plus `build-info.json` (SHA-256 directory hash and git SHA) and `offline-inventory.json` as `web-dist-<sha>` (3-day retention, `if-no-files-found: error`, `overwrite: true` for reruns, `include-hidden-files: true` to match the hashed file set, only after successful build steps). The 6 offline `web-e2e` shards download that artifact, verify the hash and checked-out HEAD, and run their shard without rebuilding. Each shard uploads its unique blob report (`e2e-blob-N`, 3-day retention, `overwrite: true`); `web-e2e-report` requires all six artifacts, runs `playwright merge-reports`, and validates exact test identities, statuses and result items against the expected inventory via `tools/ci-inventory.ts`. Connected and library jobs keep distinct build flags and validate their own inventories. `web-test` logs use a per-job `mktemp -d` cleaned on exit instead of a fixed `/tmp/test-logs` directory. No test-result cache exists; uploaded artifacts are per-SHA, non-production offline test inputs and blob evidence only.
- `web-build` runs `bun run check` (which runs `tokens:check`; `--check` fails without rewriting when `src/styles/tokens.gen.css` is stale) and then `git diff --exit-code -- src/styles/tokens.gen.css` as a second guard, enforcing committed tokens. The offline artifact is removed from the workspace/overwritten by the production profile check; production deploy remains `scripts/deploy-production.sh` with its own clean-checkout, no-synthetic `build:production` gate. No CI cache or artifact is shared across build profiles or commits; the offline artifact name and hash bind it to one SHA and one build profile.
- Local e2e port overrides are documented in `README.md` (`MQ_E2E_PORT`, `MQ_LIBRARY_PORT`, `MQ_CONNECTED_PORT`, `MQ_ARENA_PORT`); CI runners keep the defaults. Local cold install with an empty cache measured 22.2s versus 1.2s warm-cache install; hosted-runner cache restore/upload timings were not measured and may yield smaller savings.
- Fixed `actionlint` `SC2046` in `web-cross` by collecting test files into a bash array and quoting the expansion. `actionlint` and `zizmor` are clean.
- Fixed the `zizmor` template-expansion warning by passing the apt cache result through `APT_CACHE_HIT` instead of interpolating `${{ steps.apt-cache.outputs.cache-hit }}` directly into the shell script.
- Fixed the `zizmor` `artipacked` finding with `persist-credentials: false` on every checkout.
- Local worktree admission, cache/artifact measurements and hosted-runner failure policy are documented in [CI operations](CI.md); workflow permissions above are unchanged and new artifact actions are SHA-pinned like the existing actions.

## Residual risks and review schedule

- No active dependency advisories remain in OSV or `bun audit` as of 2026-12-16.
- Re-run `osv-scanner`, `bun audit`, `gitleaks`, `actionlint`, and `zizmor` on any dependency/lockfile/workflow change and at the next scheduled review on 2027-01-16.
- Re-check the cooldown-blocked versions after their eligibility dates (2026-12-17 through 2026-12-23) and update only with a security or maintenance reason.
- `wrangler` is retained as a devDependency despite knip reporting it unused because `rooms/e2e.test.ts` and deployment docs invoke the local CLI. Revisit by 2027-03-31 if the e2e test stops spawning `wrangler` directly.
- Action SHA pins do not auto-update. Review pinned action SHAs manually when updating `ci.yml`; do not return to floating tags.
- Lifecycle scripts for `esbuild` and `workerd` remain blocked by Bun (`trustedDependencies: []`). This is a deliberate installation posture, not a vulnerability; CI currently succeeds with the blocked postinstalls.
