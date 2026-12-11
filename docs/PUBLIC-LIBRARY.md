# Public quiz library (server side)

Design: `meowverse-design/2026-12-10-public-quiz-library-contracts.md` with Addendum 7 of the roadmap
decisions (owner overrides win). Everything here is OFF until `PUBLIC_LIBRARY` is set; no UI exists yet.

## Flags and secrets (library Worker)

- `PUBLIC_LIBRARY`: `0` (default; every public route is 404) | `allowlist` (session + `PUBLIC_ALLOWLIST`, anonymous 404) | `1`.
- `PUB_KEY_SECRET`: HMAC key of the `kh` pseudonyms. Missing means the whole feature is 404. NON-ROTATABLE (kh rows become unerasable); back it up with `BFF_TOKEN_KEY`.
- `PUBLIC_MEDIA`: stays `0`. The image pipeline (`library/public/media.ts`) is built and tested but not wired to publish.

## Contract in one table

| Who                             | What                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous                       | `GET discover`, `search`, `p/:pid`, and `POST p/:pid/open` (play locally / download). No cookie is read, no CORS header, `public, max-age=60`, no `Vary`. |
| Signed in                       | publish / version / patch / unpublish / appeal (`/mine*`), report, `/me`.                                                                                 |
| Moderator / admin (`pub_roles`) | `/mod/*`. Takedown, reinstate, hold, release, ban and unban need fresh auth (300 s); hold, release, ban, unban are admin only.                            |

Moderation: reports are weighted (`REPORT_WEIGHT`); a listing moves to `review` (not served) only when the open weight reaches 100. There is no raw-count auto-hide and no automatic strike ban; strikes are recorded for the human moderator. Content and copyright notices: contact@alxnko.dev; privacy: privacy@alxnko.dev (returned in `BANNED` responses and the console).

### Single-report rule (owner decision)

One `sexual_minors` report weighs 100 and hides the listing (`review`, not served) pending the owner's review. Mitigations: a reporter whose library account is younger than 24 h (first library use; `pub_publishers`/`accounts` `created_at`) weighs at most 25 per report; one reporter can move at most 3 listings to `review` per rolling day (further reports are recorded with weight 0); reporters with 3 dismissed reports weigh 0; every automatic move writes a `pub_mod_log` row (`action='auto_review'`) and increments `state.pub_review_moved` as the owner alert metric. The hourly cron also moves any live row whose weight is already at 100 (a failed ledger put never skips the hide). A publisher can appeal a `review` listing; unpublishing a `review`/`quarantined`/reported listing keeps its content 30 d and it stays in the moderator queue, and `takedown` accepts `unpublished` (then `hold` works).

Owner-visible limits of the moderation model:

- **Content can still be purged 30 days after an unpublish even with open reports** (the keep window is 30 d; a moderator must act inside it or the evidence is gone). Takedown/hold extend it.
- **Four fresh accounts can still hide a listing**: each weighs at most 25, so four reports reach 100. The per-reporter cap (3 serious reports per rolling day, counted inside the insert so parallel reports serialise) and the age cap bound how many listings one account can hide, not how many accounts one person can make. Watch `state.pub_review_moved` and the `auto_review` rows in `pub_mod_log`.
- **Re-publishing:** the same source uid cannot be re-published while a takedown, or a withdrawal still kept for moderation, exists. Copying the quiz to a new uid (a new `uid`, same content) and publishing that is NOT blocked: matching published content hashes against taken-down ones is an owner follow-up decision.
- `reinstate` goes back to the state before the takedown (`prev_state`); a withdrawn listing is never made public by a moderator action, and returning to `live` respects the publisher's live cap.

## Operator runbook

- Seed a role: `wrangler d1 execute meowquiz-library --remote --command "INSERT INTO pub_roles (sub, role, added_at) VALUES ('<sub>', 'admin', <ms>)"`.
- Kill switch (global circuit breaker, 503 everywhere, cached 30 s per isolate): `INSERT OR REPLACE INTO state (k, v) VALUES ('pub_breaker', '1')`; clear with `DELETE FROM state WHERE k = 'pub_breaker'`.
- Automatic limits: 20 publishes, 300 distinct counted opens (per caller), 20 reports per day; 200 publishes and 20 000 counted opens per UTC day globally (503 `RETRY_LATER`); 120 anonymous requests per minute per IP per isolate (best effort, 429).
- Restore (D1 Time Travel): set `PUBLIC_LIBRARY=0`, restore, replay the ledger with `readLedgerSince` + `PublicLibrary.applyLedger` (`library/public/ledger.ts`, `core.ts`) from the restore point, re-run the erasure reconcile (`reconcilePublic`), then lift the flag. The hourly cron already replays the current and previous hour.

## Lifecycle hooks

`library/public/lifecycle.ts` exports `eraseStatements` / `wipeStatements` for the F2 receiver's Phase A batch. Until F2 lands, the hourly cron (`runPublicCron`, one line in `runCron`) re-applies both for every `erased_subjects` sub and open wipe job (idempotent).

## Activation gates and known limits

- **Worker-level limits cannot protect the 100k/day request budget** shared with Auth and Meowsenger: every anonymous request is a Worker request before any Worker code runs. The per-isolate limiter (120/min per IPv4 or IPv6 /64, oldest entry evicted on overflow) and the D1 caps only bound D1 work. The activation gate for `PUBLIC_LIBRARY=1` is the WAF rate-limiting extension on `quiz.alxnko.dev/api/library/public/*` (design Q3); `allowlist` mode does not need it.
- **Images:** the re-encode codec (`Reencoder` in `media.ts`) has NO implementation: Workers Free offers no image decode. It is a prerequisite for `PUBLIC_MEDIA=1`, together with the media copy/serve routes. Public images stay disabled until both exist.
- **Wipe jobs (P3 requirement):** an open wipe job is only reconciled by the hourly cron. The F2 wipe job must call `ledgerWipe` + `wipeStatements` in its own Phase A batch; the erasure job must call `eraseStatements` (with both `kh` values). Until then erasure and wipe converge within an hour (new erasures are walked by an `erased_at` watermark, `state.pub_erase_mark`, then a 5/hour backstop).
- **Per-caller opens cap vs the global cap:** once the global daily opens cap is reached, documents are still served but uncounted, so the per-caller 300/day cap (which counts rows in `pub_usage`) no longer grows; the 120/min limiter is what bounds a single caller then.
- Bans are in the ledger (anchored on one pid, no sub) so a restore replay re-applies them; entries carry the from-state and each pid's `updated_at` and replay only when both still match.

## Not built here

Client UI and Discover screens; the media copy / serve / `advance` routes (404 while `PUBLIC_MEDIA=0`); the `pub/` orphan-prefix backstop (needs a cursor on `BlobStore.list`).
