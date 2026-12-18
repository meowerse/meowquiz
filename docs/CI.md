# CI and local verification operations

## Hosted workflow and impact-aware gates

`.github/workflows/ci.yml` keeps the existing security posture: read-only permissions,
SHA-pinned actions, `persist-credentials: false` on every checkout, exact Bun installs with
`bun install --frozen-lockfile`, and no production secrets. See
[Dependency and CI security](DEPENDENCY-SECURITY.md) for the action pins, audit results and
review schedule.

The `changes` job classifies pull-request paths from the GitHub API:

- Docs/notes changes run `check` only.
- `src-tauri/tauri.conf.json` runs check, web and Rust gates.
- Other `src-tauri` edits run the Rust gates; workflow/action edits run every gate.
- Non-PR events and PRs with 300+ changed files run every gate; if listing files fails, CI
  falls back to every gate.

Linux jobs run `web-build` (check, token diff, offline build, verified build artifact and
inventory upload, production build), `web-test` (unit, rooms leak walk, rooms real-socket
suite), the 6-way `web-e2e` shard matrix, `web-e2e-report` (merge and validate shard
reports against the inventory), library and connected Playwright journeys, and the Rust test
job. `web-cross` (macOS) runs check, unit tests and build; `rust-cross` runs Linux/macOS fmt
and tests, and the Windows `rust` job runs fmt and tests on `windows-latest`.

`tools/ci-inventory.ts` generates the exact expected Playwright test inventory from the
actual configs with `playwright test --list --reporter=json` (offline, connected, library and
library-text suites), stamps/verifies the offline build artifact with its git SHA and
directory hash, validates Playwright JSON or merged reports against the inventory
(identities, totals, expected skips and result items), and evaluates the aggregate web
verdict. The `web` job requires exact success/skip results derived from
`changes.outputs.check/web/e2e`, not just "success or skipped": a required gate that skipped,
an excluded gate that ran, a failed/cancelled gate, or missing/invalid changes outputs fails
the aggregate.

## Host-wide verification admission

Several worktrees can otherwise run Playwright, cargo or production builds on one host at
once. Wrap the top-level local command with the shared admission utility:

```bash
bun scripts/verify-admission.ts light -- bun run check
bun scripts/verify-admission.ts light -- bun test src ./library/ ./tools/ ./rooms/
bun scripts/verify-admission.ts heavy -- bun run gate
bun scripts/verify-admission.ts heavy -- bun run e2e:webkit
```

Resource classes are advisory local policy:

- `light` defaults to 2 concurrent slots: check/typecheck, unit tests, a single build, bench.
- `heavy` defaults to 1 concurrent slot: Playwright, the WebKit container, cargo/tests,
  full gates and other long or CPU/IO-heavy commands.

Environment overrides: `MQ_ADMISSION_LIGHT_SLOTS`, `MQ_ADMISSION_HEAVY_SLOTS`,
`MQ_ADMISSION_TIMEOUT_SECONDS` (default 1800) and `MQ_ADMISSION_DIR` (default
`<tmp>/meowquiz-verify-admission-<uid>`). Options `--timeout` and `--dir` override the same
settings for one invocation.

How it works and tradeoffs:

- Each class uses one persistent lock file per slot (`light-0.lock`, `heavy-0.lock`, ...) in
  a per-user directory shared by worktrees on the host. Admission uses an OS advisory file
  lock, `flock(2)` (`LOCK_EX | LOCK_NB`) loaded from libc through `bun:ffi`; there is no
  rename, stale-reclaim or unlink of live locks. The kernel releases the lock when the owning
  process exits or dies, so PID reuse and stale-age heuristics are not needed. Owner JSON
  (PID, token, start time and a truncated command label) is written after locking solely for
  diagnostics.
- Waiters poll with a bounded `--timeout`; expiry exits 75 with a message instead of waiting
  forever. A command's exit code is propagated; a missing command returns 127 and usage
  errors return 2. SIGINT/SIGTERM/SIGHUP are forwarded to the child, the lock is held until
  the child exits, and release unlocks and closes the descriptor without unlinking the file.
  Cleanup errors are swallowed so they cannot mask the command exit code.
- On Linux/macOS the state directory is created with mode `0700`; existing directories are
  rejected unless they are real directories (not symlinks), owned by the current user and not
  group/world accessible. Lock files are opened with `O_NOFOLLOW | O_NONBLOCK` and rejected
  if they are symlinks, FIFOs, directories or other non-regular files; symlink and owner/mode
  failures fail closed with a clear error. Windows is not supported: the utility exits with an
  error explaining that OS advisory file locks are Linux/macOS-only.
- `flock` is advisory and only coordinates cooperating wrappers on a local filesystem whose
  kernel implements it; network filesystems may not honor it. If the wrapper is `SIGKILL`ed
  while its child keeps running, the kernel releases the lock even though the child survives.
  This is local convenience, not a security or isolation boundary.
- On Linux/macOS the command runs as `nice -n 19 ionice -c 3 <command>` when those binaries
  exist (or whichever exists). This lowers CPU and IO priority; it does not reduce the work or
  replace the slot limit. macOS has `nice` but no `ionice`.
- Do not nest the same class wrapper (the inner wrapper would wait for a slot held by its
  parent). The utility is for local worktree coordination; hosted GitHub runners are isolated
  per job and run commands directly, so CI admission is not needed.

## Cache and artifact measurements

Local measurements on 2026-12-16 (Linux host, Bun 1.4.5, warm populated caches, commands run
under `nice -n 19 ionice -c 3`):

```text
bun install --frozen-lockfile after removing node_modules (3.4 GB ~/.bun/install/cache): 0.20 s
bun run build:              0.775 s (repeat 1.533 s), dist/ 796 KiB
bun tools/build-library.ts: 0.730 s, dist-library/ 948 KiB
bun tools/build-connected.ts: 0.710 s, dist-connected/ 1044 KiB
bun tools/build-arena-guest.ts: 0.604 s, dist-arena-guest/ 1044 KiB
Playwright 1.65.1 chromium_headless_shell-1255 local cache: 282 MiB
```

The earlier audit recorded 22.2 s cold vs 1.2 s warm for a local Bun install. A fresh
empty-cache install was attempted again for this pass, but the registry fetch did not
complete locally, so no new cold number is claimed.

Hosted cache restore/upload overhead cannot be measured on this machine. To measure it in
GitHub, compare a cold run after a cache-key change with the next warm run using job step
timings and the `actions/cache` log lines (`Cache restored from key...`, `Cache saved with
key...`), recording the run IDs with any CI change. The workflow cache choices remain:

- **Bun dependency cache:** every Bun job restores `~/.bun/install/cache` with a key over
  `bun.lock`, `package.json` and `bunfig.toml` (OS-scoped, OS-only restore fallback) and still
  runs `bun install --frozen-lockfile`. The cache holds package tarballs; installs still
  verify the lockfile and build from the checkout.
- **Browser binaries:** the Playwright jobs (`web-e2e` 6 shards, `web-e2e-library` and
  `web-e2e-connected`) restore `~/.cache/ms-playwright` keyed by runner OS and the exact
  Playwright version, and install only the headless shell
  (`bunx playwright install chromium --only-shell`) on a cache miss. A warm hit skips the
  install step. All 8 Linux e2e jobs share the version-keyed cache; on the first run after a
  Playwright version bump, parallel jobs can each miss and download the same shell before one
  saves the cache. A serialized prewarm job was considered and rejected: it would add a
  producer dependency and failure path to eight jobs to avoid one occasional ~282 MiB
  download. Revisit if Playwright version changes become frequent or cache eviction causes
  repeated misses.
- **Generated artifacts:** `web-build` copies the verified offline `dist/` into
  `ci-artifacts/`, writes `build-info.json` (checked-out git SHA, directory SHA-256 and file
  count) and `offline-inventory.json`, and uploads them as `web-dist-<sha>` with 3-day
  retention and `if-no-files-found: error` before the production build overwrites `dist/`.
  The six offline `web-e2e` shards download that artifact (hidden build files included in the
  hash/upload), verify the hash and git SHA against their checked-out HEAD, then install
  dependencies/browsers and run their shard without rebuilding. Each shard uploads its unique
  Playwright blob report (`shard-N.zip`) as `e2e-blob-N`; build and blob uploads set
  `overwrite: true` so rerunning a workflow attempt does not fail with an artifact-name conflict; `web-e2e-report` requires all six names, runs `playwright merge-reports`
  with JSON + list reporters, and validates exact test identities/statuses/result items
  against `offline-inventory.json`. Connected and library jobs keep their distinct build
  flags (`build:connected`, `build-library` with/without text-only env) and validate their
  JSON-reporter results against their own inventories. Upload steps run only after earlier
  steps succeed; there is no `if: always()` artifact upload. Local builds measured about
  0.6–1.5 s and 0.8–1.0 MiB (above); hosted artifact overhead was not measured. Revisit the
  shard artifact handoff if its upload/download time or size becomes material relative to a
  shard run.

## Hosted-runner failure handling

- Do not bypass required checks, set `continue-on-error`, upload partial/failing build
  artifacts, or merge with a cancelled required job. The aggregate `web` job must stay green
  for a merge; it fails on any mismatch between `changes` outputs, expected
  success/skipped gates, job results, or the merged e2e inventory.
- If a job is cancelled or fails before any repository step runs and the message is
  `The job was not acquired by Runner of type hosted` (or another explicit runner
  provisioning/infrastructure error), treat it as non-code infrastructure failure,
  especially when GitHub cancels the macOS `rust-cross` matrix entry. Check that the job has
  no failing step logs, then use GitHub's **Re-run failed jobs** on that workflow run. Do not
  push an empty commit to retry and do not change code to work around runner availability.
- A superseded pull-request run cancelled by the `ci-${{ github.ref }}` concurrency group is
  expected; only the latest run on the PR needs to pass. Pushes to `main` are not cancelled
  by newer runs. Manual `workflow_dispatch` runs on `main` are also not cancelled, but manual
  runs on branches share the branch concurrency group and can be cancelled by newer branch
  runs.
- If the same infrastructure cancellation repeats after a rerun (for example a persistent
  macOS runner shortage), record the run URL and error in the PR or issue, wait for runner
  availability, and retry the failed job later. No third-party auto-retry action is added:
  action pins stay minimal and SHA-locked, and workflow-level retries can hide real failures.
- When editing the workflow, re-run YAML syntax validation, `actionlint` and `zizmor` where
  available, and preserve all SHA pins, read-only permissions and
  `persist-credentials: false` checkout settings.
