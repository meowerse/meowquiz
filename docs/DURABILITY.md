# Storage durability verification (web / IndexedDB)

This document records the real-browser verification of MeowQuiz persistence, the measured
MemoryStorage vs IndexedDB comparison, and the remaining limits. The Playwright app checks run
against the production build with the same security headers and CSP as production
(`tools/serve-dist.ts`). The standalone storage benchmark (`tools/bench-storage.ts`) serves only a
bundled storage-class harness from a bare local Bun server without the app shell or its CSP, so it
measures IndexedDB/localStorage behaviour rather than CSP. No runtime dependency was added.

## What is verified

Automated specs: `e2e/durability.spec.ts` (11 tests, Chromium, 2 workers) plus the existing
persistence/editor/resume/multi-host specs and unit tests.

- **Immediate reload after scoring**: scoring clicks followed straight away by `page.reload()`
  keep the score on `/play`. Session state is synchronously mirrored into a scoped
  `localStorage` journal (`meowquiz:journal:<encoded-scope>:session`) before the asynchronous
  IndexedDB snapshot/checkpoint save runs. Scopes are the hashed account key (`accounts/<k>/`) or
  `local` for the device, encoded in the key so a raw subject like `local` or a separator cannot
  collide. `loadWorkspace` replays a newer journal through the normal `saveSession` path (snapshot
  first, then checkpoint) and drops it after commit. If replay fails it rejects instead of returning
  stale disk state, keeping the journal for the next load; equal-stamp committed checkpoints verify
  the snapshot and repair it from the journal before clearing. A deterministic test kills the
  session checkpoint write with a `QuotaExceededError` after scoring, reloads, and verifies the
  journal repairs both the snapshot and checkpoint (`score: 200`, `answered: ["0:1"]`).
- **Browser context restart**: a persistent Chromium profile (`launchPersistentContext` with a
  temporary user-data directory) saves a quiz in the editor, changes settings, starts and scores a
  game, closes the whole context, and reopens the same profile. The reopened app shows the quiz,
  settings, resumed score (200), checkpoint snapshot, and a recovery draft created after the restart
  is offered again after a second restart. Temporary profiles and artifacts are removed by the test
  and are not in git.
- **Process termination**: a raw Chromium process is driven over CDP, a score is committed, and the
  browser process is killed with `SIGKILL` (no unload handlers). Relaunching the same profile and
  opening `/play` restores the board with score 200.
- **Snapshot repair and retention**: corrupting the `session-quiz/<revision>.json` entry causes the
  next save to reject it and atomically rewrite a valid snapshot (`schema: 1`, matching revision and
  quiz); reload then resumes the revealed question. Snapshot GC is active: bounded maintenance runs
  at startup after workspace/library load, after backup restore, and after abandoning, deleting or
  clearing a saved game (after its session write flushes), keeping snapshots referenced by
  `session.json` checkpoints, the quiz library, active leases or fresh grace, and only collecting
  unreferenced snapshots after a 7-day grace (ledger `session-quiz-gc.json`, excluded from
  backups). Before deleting validated snapshot bytes, GC durably copies them to
  `session-quiz-quarantine/<revision>.json` (the quarantine directory is excluded from backups,
  legacy import, storage stats and normal `session-quiz/` listings; revision names are validated 64
  lowercase hex). Loads validate and may read a quarantine copy when the primary snapshot is
  missing, rechecking primary once after a quarantine miss to bridge a concurrent recovery; the
  session-journal health check uses the same primary-or-quarantine validation. A failed
  post-removal reference check restores referenced copies immediately; a crash or restore write
  failure leaves the quarantine copy, which the next maintenance run restores to `session-quiz/`.
  Referenced quarantine entries are restored when primary is missing and the quarantine copy is
  retained rather than purged, so a concurrent GC removal in flight cannot lose the only copy; purge
  happens only after a successful reference scan confirms the revision unreferenced. Backups
  materialize a referenced validated quarantine-only snapshot under canonical
  `session-quiz/<revision>.json` so restored games keep it. Pending session journals keep the saved
  game recoverable even if GC has already collected an expired orphan snapshot: replay writes the
  snapshot then checkpoint from the journal, and equal-stamp or lower-stamp journal paths clear the
  journal only after the stored checkpoint and snapshot (primary or validated quarantine) verify
  healthy. A newer committed checkpoint gets only its snapshot repaired from the journal bytes,
  without overwriting the newer checkpoint.
- **Storage failures and retry**:
  - `QuotaExceededError` on `session.json` during scoring shows the localized "not saved to disk"
    notice, leaves the previous valid checkpoint untouched, and commits after the next save once
    writes succeed.
  - Aborting the `settings.json` IndexedDB transaction shows the same notice, leaves the stored
    settings valid, and the next change commits (newest value wins).
  - A failed/blocked `indexedDB.open` used to poison or hang `BrowserStorage` for the lifetime of
    the page. The cached promise now resets on rejection, `blocked` rejects instead of hanging, and
    `versionchange`/`close` listeners plus closed-connection transaction errors clear the cached
    connection. Harness tests cover failed open retry, blocked open retry, externally closed
    connection recovery, and database deletion/versionchange recovery without reload.
  - Account/space removal clears that account's settings and session journals as well as its
    IndexedDB cache and editor drafts, leaving the device and other accounts untouched.
  - Backup restore drops both journals only after a successful restore that replaced settings or
    session; a failed restore or session-only restore/archive coordination is covered by unit tests.
  - Existing editor quota/retry tests and settings failure tests still pass.
- **Simultaneous writers / multiple tabs**:
  - Two active operator tabs in one context: the second is refused by the Web Locks host lock
    ("open in another tab", no start/editor controls). The first tab's `session.json` IndexedDB
    commit is forced to fail, confirming only the synchronous journal holds the score; when the
    first tab closes, the waiting tab is promoted, replays the journal, clears it, and resumes the
    game with score 200 while the committed checkpoint catches up.
  - Two independent pages hammer the same scoped IndexedDB root with interleaved stamps
    (`Promise.all`): read-modify-write CAS is serialized by IndexedDB readwrite transactions, the
    highest stamp wins, and two equal stamps produce exactly one `true` writer (first committed
    value kept).
  - Editor baseline: local editor saves are last-writer-wins on `quizzes/<id>.json`; there is no
    local revision/conflict dialog or merge. The Web Locks host gate normally prevents a second
    operator tab from editing at all. In the cloud engine, `editorSave` re-reads the stored hash and
    saves a conflict copy instead. If `navigator.locks` is unavailable, `useHostLock` holds in both
    tabs, so local concurrent editing falls back to last-writer-wins plus CAS on settings/session
    only.

## Measured: MemoryStorage vs IndexedDB

Command (reproducible; prints JSON, nothing written to git):

```bash
bun tools/bench-storage.ts --samples=50 --batch=25
```

Measured 2026-12-16T17:43:53Z with Bun 1.4.5 on Linux x64 (AMD Ryzen 5 240, 30.6 GiB RAM),
headless Chromium 159.0.8154.6, fresh temporary profile, production-relevant storage classes bundled
from `e2e/durability-harness.ts`. Each of the 50 measured samples runs 25 sequential operations and
divides elapsed time by 25; 3 warmup batches are excluded. Median is the average of the two middle
sorted samples; p95 is nearest-rank (`sorted[ceil(0.95*n)-1]`). Times are per operation in ms.

| Workload                                                                   | MemoryStorage median / p95 | IndexedDB median / p95 |
| -------------------------------------------------------------------------- | -------------------------: | ---------------------: |
| Settings CAS write (`writeIfNewer`)                                        |              0.004 / 0.012 |          0.120 / 0.160 |
| Session checkpoint save (`saveSession`, snapshot validated, not rewritten) |              0.044 / 0.056 |          0.338 / 0.392 |
| Snapshot atomic write (`writeTextAtomic`, ~demo quiz JSON)                 |              0.004 / 0.008 |          0.068 / 0.076 |

Interpretation and honesty:

- These are one run on one machine/filesystem; absolute values vary between runs and with disk,
  CPU power state and browser profile. IndexedDB is roughly 30x slower for the settings CAS write
  (0.120 vs 0.004 ms median) and about 8x slower for a checkpoint save in this run, but all measured
  operations are well under 1 ms. The benchmark runs in a bare harness page without the app CSP.
- `session-checkpoint-save` includes validating the existing snapshot (read + hash/parse check),
  reading the stored checkpoint, and the CAS checkpoint write; the first save of a new quiz
  revision also writes one snapshot, which is the snapshot-atomic-write row.
- The session journal adds a synchronous `localStorage.setItem` of the full serialized session
  state on every queued save. That cost is outside the table; it is the safety copy for a reload
  that kills the IndexedDB transaction, and it is caught if localStorage quota/blocking rejects it.
  Stamp checks for journal overwrite/clear read the small leading `"stamp"` field without parsing
  the full quiz/session JSON. Browsers cap localStorage per origin (commonly around 5 MB, UTF-16
  units depending on engine); no silent size cap is applied because dropping the journal would
  weaken crash recovery, so a very large quiz can make the journal write fail while the primary
  IndexedDB save still runs. Session ticks serialize the full session state; non-critical timer
  display updates stay in React state and only durable game changes enqueue a save.
- IndexedDB transactions use the browser default durability; this measures in-process commit
  acknowledgement and survival of a page reload / browser process kill, not power loss or fsync
  latency.

## Failure modes

| Condition                                  | User-visible behavior                                                      | Stored data                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| IndexedDB `put` throws quota/error         | "Not saved to disk: ..." notice; value stays pending in the save queue     | Previous committed file stays valid; in-flight transaction writes nothing                   |
| IndexedDB transaction aborts               | Same failure notice                                                        | Old file intact; next save/flush retries the newest value                                   |
| IndexedDB open fails transiently           | Save rejects and notices; next save retries opening (no reload required)   | Nothing written until retry succeeds                                                        |
| Reload/page close kills in-flight save     | Next load replays newer settings/session journal entry                     | Snapshot then checkpoint committed before journal clears                                    |
| Journal replay write fails                 | Load reports the failure instead of showing stale disk state; journal kept | Existing disk files unchanged; next load/retry can replay                                   |
| Journal write itself fails (quota/blocked) | Primary save still runs; no journal safety copy                            | Normal save path unchanged; reload during in-flight write can lose the newest value         |
| Snapshot missing/corrupt                   | Next save/equal-stamp replay rewrites it atomically; resume verifies hash  | Valid snapshot restored; tampered snapshot rejected, exact-hash library copy may substitute |
| Snapshot GC removal interrupted/fails      | Next maintenance restores referenced quarantine copy; load may read it     | Validated copy kept in `session-quiz-quarantine/` until restored or safely purged           |
| Equal-stamp repair fails after commit      | Journal kept; next load retries snapshot repair without overwriting file   | Newer checkpoint kept; snapshot restored from journal bytes                                 |
| Process killed after commit                | App relaunches from disk                                                   | Committed checkpoint/settings/snapshots/editor drafts present                               |
| Process killed before commit               | Latest click may not be on disk; save journal may still replay if written  | Previous committed state; no partial transaction                                            |

## Limitations and owner hardware checks

- **Tauri/native filesystem was not runtime-tested here.** The Rust storage path has unit tests and
  its lock/fsync design is documented in `docs/SAVE_FORMAT.md`, but this environment ran only web
  Chromium. Before release on desktop owners should run:
  ```bash
  cargo test --manifest-path src-tauri/Cargo.toml
  bunx @tauri-apps/cli@2 build
  ```
  Then on real Windows/macOS/Linux hardware: start a game, score, kill the app process immediately
  after the score appears, relaunch and resume; also verify portable `./data` survives a folder copy
  and a read-only/full disk shows the save-failure notice and retries.
- No WebKit/Firefox run in this environment; `e2e-webkit.sh` remains the separate cross-engine
  check. Browser quota simulation uses patched IndexedDB methods, not a truly full disk.
- IDB durability uses browser default (not strict fsync) and no power-loss test exists.
- Snapshot GC is active with a 7-day recovery grace and bounded maintenance runs (startup, page
  changes and after session saves). Referenced snapshots still grow with distinct live quiz
  revisions and count against backup size limits; unreferenced ones are collected only after grace.
  Quarantine copies are temporary crash-recovery files excluded from backups and normal listings;
  if a restore target remains unwritable they stay until a later maintenance run can restore them,
  and are purged only after an unreferenced reference scan. Recovery is covered by adapter-level
  tests; no real filesystem crash or power-loss test has been run for it.
- A radical reload in the narrow window before React's save effect writes the journal can still lose
  that click; the deterministic test covers the realistic in-flight write window.
