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

## Operator runbook

- Seed a role: `wrangler d1 execute meowquiz-library --remote --command "INSERT INTO pub_roles (sub, role, added_at) VALUES ('<sub>', 'admin', <ms>)"`.
- Kill switch (global circuit breaker, 503 everywhere, cached 30 s per isolate): `INSERT OR REPLACE INTO state (k, v) VALUES ('pub_breaker', '1')`; clear with `DELETE FROM state WHERE k = 'pub_breaker'`.
- Automatic limits: 20 publishes, 300 distinct counted opens (per caller), 20 reports per day; 200 publishes and 20 000 counted opens per UTC day globally (503 `RETRY_LATER`); 120 anonymous requests per minute per IP per isolate (best effort, 429).
- Restore (D1 Time Travel): set `PUBLIC_LIBRARY=0`, restore, replay the ledger with `readLedgerSince` + `PublicLibrary.applyLedger` (`library/public/ledger.ts`, `core.ts`) from the restore point, re-run the erasure reconcile (`reconcilePublic`), then lift the flag. The hourly cron already replays the current and previous hour.

## Lifecycle hooks

`library/public/lifecycle.ts` exports `eraseStatements` / `wipeStatements` for the F2 receiver's Phase A batch. Until F2 lands, the hourly cron (`runPublicCron`, one line in `runCron`) re-applies both for every `erased_subjects` sub and open wipe job (idempotent).

## Not built here

Client UI and Discover screens; the media copy / serve / `advance` routes (404 while `PUBLIC_MEDIA=0`); the `pub/` orphan-prefix backstop (needs a cursor on `BlobStore.list`).
