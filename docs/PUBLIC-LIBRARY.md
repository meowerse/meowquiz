# Public quiz library (server side)

Design: `meowverse-design/2026-12-10-public-quiz-library-contracts.md` with Addendum 7 of the roadmap
decisions (owner overrides win). Production runs the text-only public library (`PUBLIC_LIBRARY=1`, `PUB_KEY_SECRET` set,
WAF rate limit on `/api/library/public/*`); set `PUBLIC_LIBRARY=0` to pause (needs config deploy) or use the D1
`pub_breaker` kill switch below. `PUBLIC_MEDIA` stays 0.

## Flags and secrets (library Worker)

- `PUBLIC_LIBRARY`: `0` (every public route is 404) | `allowlist` (session + `PUBLIC_ALLOWLIST`, anonymous 404) | `1`. Committed production config sets `1` (text-only); pausing requires setting `0` and redeploying or inserting D1 `state pub_breaker` (503 everywhere).
- `PUB_KEY_SECRET`: HMAC key of the `kh` pseudonyms (anonymous caps, fingerprints/reports, usage). Missing means the whole feature is 404 (fail closed). NON-ROTATABLE (kh rows become unerasable); back it up with `BFF_TOKEN_KEY`. It is not a storage or R2 key: its presence does not contradict `TEXT_ONLY=1`.
- `PUBLIC_MEDIA`: stays `0`. The image pipeline (`library/public/media.ts`) is built and tested but not wired to publish. `TEXT_ONLY=1` or a missing `BLOB` never enables it: image-bearing publications remain refused (`MEDIA_NOT_ALLOWED`) and no public image route is served or stored.

### Text-only activation

The public text library works with `TEXT_ONLY=1` and no `BLOB` binding: listings, versions, reports, moderation and erasure metadata live in D1. When `BLOB` is absent (or `TEXT_ONLY=1`), the public library runs without the R2 write-ahead ledger: transitions apply in D1 without writing or replaying `pub-ledger` objects, and `pruneLedger`/`readLedger` are skipped. The hourly cron still runs `reconcilePublic` and `publicCron` (sweep, weight check, retention deletes) in text-only mode; only private media GC is skipped. `storageUncertain` treats public text listings/versions/mod-log as D1 text, not R2 evidence, while `r2_used`, media balances, non-empty refs and `pub_media` still block text-only settlement and fail closed on a history of storage use.

## Contract in one table

| Who                             | What                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous                       | `GET discover`, `search`, `p/:pid`, and `POST p/:pid/open` (play locally / download). No cookie is read, no CORS header, `public, max-age=60`, no `Vary`. |
| Signed in                       | publish / version / patch / unpublish / appeal (`/mine*`), report, `/me`.                                                                                 |
| Moderator / admin (`pub_roles`) | `/mod/*`. Takedown, reinstate, hold, release, ban and unban need fresh auth (300 s); hold, release, ban, unban are admin only.                            |

Moderation: reports are weighted (`REPORT_WEIGHT`); a listing moves to `review` (not served) only when the open weight reaches 100. There is no raw-count auto-hide and no automatic strike ban; strikes are recorded for the human moderator. Content and copyright notices: contact@alxnko.dev; privacy: privacy@alxnko.dev (returned in `BANNED` responses and the console).

### Single-report rule (owner decision)

One `sexual_minors` report weighs 100 and hides the listing (`review`, not served) pending the owner's review. Mitigations: a reporter whose library account is younger than 24 h (`first_library_use`, see below; `pub_publishers`/`accounts` `created_at`) weighs at most 25 per report; one reporter can move at most 3 listings to `review` per rolling day (further reports are recorded with weight 0); reporters with 3 dismissed reports weigh 0; every automatic move writes a `pub_mod_log` row (`action='auto_review'`) and increments `state.pub_review_moved` as the owner alert metric. The hourly cron also moves any live row whose weight is already at 100 (a failed ledger put never skips the hide). A publisher can appeal a `review` listing; unpublishing a `review`/`quarantined`/reported listing keeps its content 30 d and it stays in the moderator queue, and `takedown` accepts `unpublished` (then `hold` works).

Owner-visible limits of the moderation model:

- **Evidence retention (Addendum 8):** content of a kept-unpublished, removed or quarantined listing is NOT purged while a report is open or an appeal is pending: every hourly sweep pushes `purge_after` out by 30 d for such rows, so the content goes one retention period (30 d) after the last case closes (a dismissal, a takedown that closes the reports, `uphold` of an appeal, `reinstate`). `uphold` declines an appeal (one appeal per takedown; a new takedown or a reinstatement resets it). An ordinary withdrawal without a case is still purged at once. A held listing keeps its own 90 d. A case nobody closes keeps its evidence: the moderator queue shows it, which is the operational control.
- **Four fresh accounts can still hide a listing**: each weighs at most 25, so four reports reach 100. The per-reporter cap (3 serious reports per rolling day, counted inside the insert so parallel reports serialise) and the age cap bound how many listings one account can hide, not how many accounts one person can make. Watch `state.pub_review_moved` and the `auto_review` rows in `pub_mod_log`.
- **Re-publishing:** the same source uid cannot be re-published while a takedown, or a withdrawal still kept for moderation, exists. A copy under a NEW uid is refused too (CONFLICT with contact info) by a canonical content fingerprint (`pub_versions.fp`, `library/public/fingerprint.ts`): NFKC, lower case, collapsed whitespace, option order and ids/notes/title ignored. It matches removed, quarantined and kept-unpublished listings, the moderator denylist (`deny_content` action) and the hash-only record (`pub_fp_deny`, kind `takedown`) that a purge leaves behind (aged out after 2 years; it holds no content and no subject). It is NOT the only mechanism: any real edit (wording, punctuation, question order, number of options) changes the fingerprint, so moderators watch for near copies and can denylist the new content too; two unrelated authors with identical trivial content also collide (refusal with a contact address, never a ban). Check-then-write: a takedown racing a publish is caught by the next publish.
- **Queue priority:** `GET mod/queue` orders by category severity (base weight of the heaviest open report, so a `sexual_minors` or `illegal` report from a new or capped account still leads), then the weight counted, then age. Capped (even weight 0) reports always enter the queue.
- **Reporter age (`first_library_use`, stopgap):** until Auth can vouch for it, a reporter's age is the earliest trace of the subject in the library (`accounts`/`pub_publishers` `created_at`), so a first report of an old account is capped at 25. `PubDeps.accountCreatedAt(sub)` is the port for the verified account creation time from Auth (ms, null = unknown); when it returns a value it replaces `first_library_use`. It is not wired: no Auth call exists for it.
- `reinstate` goes back to the state before the takedown (`prev_state`); a withdrawn listing is never made public by a moderator action, and returning to `live` respects the publisher's live cap.

## Operator runbook

- Seed a role: `wrangler d1 execute meowquiz-library --remote --command "INSERT INTO pub_roles (sub, role, added_at) VALUES ('<sub>', 'admin', <ms>)"`.
- Kill switch (global circuit breaker, 503 everywhere, cached 30 s per isolate): `INSERT OR REPLACE INTO state (k, v) VALUES ('pub_breaker', '1')`; clear with `DELETE FROM state WHERE k = 'pub_breaker'`.
- Automatic limits: 20 publishes, 300 distinct counted opens (per caller), 20 reports per day; 200 publishes and 20 000 counted opens per UTC day globally (503 `RETRY_LATER`); 120 anonymous requests per minute per IP per isolate (best effort, 429).
- Restore (D1 Time Travel): set `PUBLIC_LIBRARY=0`, restore, replay the ledger with `readLedgerSince` + `PublicLibrary.applyLedger` (`library/public/ledger.ts`, `core.ts`) from the restore point, replay Auth's purge SETs (each reopens its purge job, which re-runs the erase cascade with the raw sub; `erased_subjects` cannot be enumerated back to subs), then lift the flag. The hourly cron already replays the current and previous hour.

## Lifecycle hooks

`erased_subjects.sub` holds `v1:HMAC(ERASURE_PEPPER, sub)`, never a raw sub (`library/erasure.ts`). Consequences:

- The erase cascade (`eraseStatements`, `library/public/lifecycle.ts`) runs where the raw sub exists: appended to the receiver's Phase A batch (`ReceiverDeps.publicErase`, listings un-served atomically with the erasure record) and repeated by the purge job's D1 phase and settle sweep (`JobDeps.publicErase`, idempotent). It is wired by `publicEraser(env)`; without `PUB_KEY_SECRET` it emits only the sub-keyed statements. The cron no longer walks `erased_subjects`; it walks purge job rows instead (below), plus open wipe jobs.
- Every guard recomputes `erasure.lookup(sub)` (`PubDeps.erasure`, same keying as the private library) and binds it to `json_each(?)`: publish/version guard (`?6`), patch, report, ban, `whyRefused`, `visible`. Discover/search cannot join a keyed id per row, so they hide every listing whose `publisher_sub` has any purge job row (`lifecycle_jobs`, kept 30 d after done). `tools/check-erasure.ts` (part of `bun run guards`) fails on a raw `erased_subjects.sub` comparison or a `SELECT sub ... FROM erased_subjects` in `library/`.
- Self-healing: `reconcilePublic` walks `lifecycle_jobs` purge rows (open and done, the 30 d raw-sub record) by a watermark on `(updated_at, sub)` (`state.pub_purge_mark`, 5 per run) and re-applies `eraseStatements`. The sub-keyed statements are always emitted; the kh-keyed ones (reports, usage, mod log) need `PUB_KEY_SECRET`, so a cascade that ran without it is completed by the cron once it is set. `pub_mod_log` has an index on `actor_kh` (`pml_actor`) for that update. LIMIT: kh-keyed rows are matched by `HMAC(PUB_KEY_SECRET, sub)`. A cascade that ran before the secret was set (or under a different one) cannot find rows written under another secret, so setting the secret later completes only rows written under it; the secret is NON-ROTATABLE (see above), and rotating it orphans every existing kh row (they become unerasable, not merely late). In text-only mode the cron still reconciles and sweeps from D1; there is no R2 ledger replay, so the restore runbook's ledger step applies only when a bucket (`pub-ledger`) was in use.
- Cron budget: the public cron runs last on whatever is left of the Worker's shared 48-call budget (purge-job reconcile, sweep, weight check, housekeeping, then the ledger replay LAST, which downloads at most 5 entries oldest-hour first and charges each download with its apply; each step charges its worst case and stops when out, 20 listings / 5 ledger entries / 5 review moves per run at most). Hourly housekeeping is one batch/subrequest of four indexed `DELETE`s, each capped at `CLEANUP_CHUNK` (1000) rows per table; the rest resumes next hour. Under a maximal lifecycle load it may get nothing for that run; its work is resumable and never blocks erasure (the purge job does the cascade). In text-only mode the ledger prune/replay steps cost nothing and are skipped; sweep still deletes D1 rows for text listings without calling R2.
- Known limits: a listing of an account whose purge job row was pruned (done and older than 30 d) is not rediscoverable from `erased_subjects`. A database restore rolls the purge job row and the keyed record back with everything else, so the account's listings are public again until Auth re-delivers the purge (UNVERIFIED that Auth can re-mint it, see docs/LIBRARY-DEPLOY.md section 4); the Discover filter only covers a listing that reappears while its job row exists.
- Wipe jobs are unchanged: they carry the raw sub and are reconciled hourly.

## Migration order

`library/schema.sql` and `library/migrations/` are ordered 0001 init, 0002 room pins, 0003 lifecycle receiver (PR 49), 0004 public library, 0005 D1 hot-path indexes. Apply in numeric order on an existing database; 0003's `ALTER TABLE ... ADD COLUMN` is not re-runnable, while 0005 only uses `CREATE INDEX IF NOT EXISTS` (re-runnable) and is mirrored in `library/schema.sql`.

## D1 hot-path indexes, writes and cleanup bounds (0005)

`0005_d1_indexes.sql` adds only indexes justified by cleanup/due/search paths. `library/indexes.test.ts` applies 0001..0005 to a fresh SQLite database, checks it matches `schema.sql` and re-applies 0005, then runs `EXPLAIN QUERY PLAN` on the exact hot statements against production-like row mixes (no `sqlite_stat1`, like D1). Before -> after plans:

- `idx_pub_usage_day`: hourly usage cleanup (`sweep.ts`, `DELETE ... day < ?`) `SCAN pub_usage` -> covering index range seek.
- `idx_pub_versions_state_created` (partial `copying`/`retired`/`failed`, so ready publishes skip it): abandoned `copying` timeout update and `retired`/`failed` version sweep (`sweep.ts`) `SCAN pub_versions` / `SCAN v` -> state/created index seek.
- `idx_pub_reports_closed` (partial `status <> 'open'`), `idx_pub_fp_deny_kind_at`, `idx_pub_mod_log_at`: 90 d report, 2 y takedown-hash and 1 y audit-log retention deletes (`sweep.ts`) `SCAN` -> index seeks. Partial report index skips open reports.
- `idx_pub_terms_pid_term`: extra search terms (`core.ts` `searchSql` EXISTS) `pt_pid` pid-only lookup plus term filter -> covering `(pid, term)` range; the term driver keeps PK `(term, pid)`. Existing `pt_pid` remains (drop only in a separate verified migration).
- `idx_pending_revocations_next`: `SessionStore.dueRevocations` pending revocations scan + temp sort -> `next_at` index seek in order.
- `idx_sessions_abs_exp`: cron expired-session delete (`session-store.ts`) `SCAN sessions` -> index range seek.
- `idx_lifecycle_inbox_received`: cron inbox retention delete (`jobs.ts`) `SCAN lifecycle_inbox` -> index range seek.
- `idx_lifecycle_jobs_due` / `idx_lifecycle_jobs_done` (`purge`, `phase <> 'done'` / `phase = 'done'`): due purge-job select and 30 d done purge prune (`jobs.ts`) `SCAN ... USING lj_one_purge` -> partial index seek; `idx_lifecycle_revokes_due` / `idx_lifecycle_revokes_done` (`done_at IS NULL` / `IS NOT NULL`): due revoke select and 8 d done revoke prune `SCAN` + temp sort -> partial index seek.
- `idx_quizzes_deleted` + `idx_quizzes_sub_deleted` (partial `deleted_at IS NOT NULL`, covering `seq` for the floor): 90 d tombstone delete and account `tomb_floor_seq` correlated lookup (`store-d1.ts`) `SCAN quizzes` / `q_seq` sub `SCAN` -> index seeks.

Write/cleanup behavior: the counted-open batch is now one conditional `state` upsert (folding init, day rollover and `pub_opens_day`) plus the listing update; publish/newVersion prepend the same single upsert instead of seven statements. The upsert's `WHERE` clauses only write rows whose day/value changes, so same-day publishes touch no state row there. Rollover still atomically resets both `pub_publishes_day` and `pub_opens_day` and advances `pub_day`, preserving daily caps/quotas. Hourly housekeeping runs four bounded indexed deletes (`rowid IN (SELECT rowid ... LIMIT 1000)` via `CLEANUP_SQL`), one batch/subrequest as before; 1000 rows/hour/table (24k/day > 20k max counted opens/day) drains `pub_usage`, and leftovers resume next hour. Partial indexes keep write overhead off rows outside due/old/deleted/non-open states.

## Distribution hold (NEW_CONTENT_DISTRIBUTION)

`NEW_CONTENT_DISTRIBUTION` (`src/contracts/quiz.ts`) and the server twins `SERVER_NEW_CONTENT` / `PUBLIC_NEW_CONTENT` (`library/public/protocol.ts`) are `true` now that the compatibility guard is deployed. `snapshotOf`, the one choke point of publish AND new-version, still refuses with 422 `QUIZ_INVALID` anything the client cannot safely play: schema above `MAX_KNOWN_SCHEMA`, unknown required capabilities, unsupported question types, invalid quiz content (including an empty/duplicate/out-of-range multiple-correct set), and any schema the compatibility hold explicitly blocks if the flag is turned back off. Known schema-3 multiple-correct documents publish and open; unsupported/future question types remain held/rejected and nothing is written. Older 2/3/5/6-option choice quizzes also publish now. Tests: `library/public/distribution.test.ts`.

The content fingerprint (`fingerprint.ts`) covers every option of a 2 to 6 option choice question, the option order-independent text set of a multiple-correct question, and the canonical raw JSON (sorted keys, notes removed) of an unsupported question, so it stays deterministic. Multi publishes strip `notes` like every other question type.

## Activation gates and known limits

- **Worker-level limits cannot protect the 100k/day request budget** shared with Auth and Meowsenger: every anonymous request is a Worker request before any Worker code runs. The per-isolate limiter (120/min per IPv4 or IPv6 /64, oldest entry evicted on overflow) and the D1 caps only bound D1 work. The activation gate for `PUBLIC_LIBRARY=1` is the WAF rate-limiting extension on `quiz.alxnko.dev/api/library/public/*` (design Q3); `allowlist` mode does not need it.
- **Images:** the re-encode codec (`Reencoder` in `media.ts`) has NO implementation: Workers Free offers no image decode. It is a prerequisite for `PUBLIC_MEDIA=1`, together with the media copy/serve routes. Public images stay disabled until both exist.
- **Wipe jobs (P3 requirement):** an open wipe job is only reconciled by the hourly cron. The F2 wipe job must call `ledgerWipe` + `wipeStatements` in its own Phase A batch; the erasure cascade is already called by Phase A and the purge job (`publicEraser`). Erasure is applied in the receiver's Phase A and the purge job; wipe converges within an hour.
- **Per-caller opens cap vs the global cap:** once the global daily opens cap is reached, documents are still served but uncounted, so the per-caller 300/day cap (which counts rows in `pub_usage`) no longer grows; the 120/min limiter is what bounds a single caller then.
- Bans are in the ledger (anchored on one pid, no sub) so a restore replay re-applies them; entries carry the from-state and each pid's `updated_at` and replay only when both still match.

## Not built here

Client UI and Discover screens; the media copy / serve / `advance` routes (404 while `PUBLIC_MEDIA=0`); the `pub/` orphan-prefix backstop (needs a cursor on `BlobStore.list`).
