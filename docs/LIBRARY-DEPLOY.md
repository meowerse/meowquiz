# MeowQuiz production deploy runbook (library, rooms, frontend on quiz.alxnko.dev)

Specs: `meowverse-design/2026-12-10-quiz-production-consolidation-design.md` (wins) and
`2026-12-08-cloud-library-contracts.md` (R1-R12). Nothing here is run by a builder: the owner/orchestrator runs
`scripts/deploy-production.sh`. The migration number `0001_init` is PROVISIONAL (renumber at integration).

Never put a secret on a command line, in a file in the repo, or in a log. Wrangler is pinned
(`WR="bunx wrangler@4.172.1"`). `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` come from the environment.

## 0. Topology (one origin, three Workers)

| Worker              | Serves                                        | Reached through                       |
| ------------------- | --------------------------------------------- | ------------------------------------- |
| `meowquiz` (static) | everything else                               | the Custom Domain `quiz.alxnko.dev`   |
| `meowquiz-library`  | `/api/auth/*`, `/api/library/*`               | routes (`library/wrangler.jsonc`)     |
| `meowquiz-rooms`    | `/api/rooms*`, `/api/join*`, `/api/pairings*` | three routes (`rooms/wrangler.jsonc`) |

The patterns do not overlap, so no rule ranks library against rooms. Route over Custom Domain precedence on
the same host is a DEPLOY-TIME CHECK (the script's first smoke: `GET /api/auth/session` must answer 401 with the
library's JSON body, not the static site's 404). Rooms never fetch library paths: they call `SESSION.resolve`
and `SESSION.check` over the service binding. The library Worker must therefore be deployed BEFORE rooms.

### Deploy order for the 2-6 options + forward-compat release

1. **Rooms Worker first** (or with the frontend): the rooms bundle the shared `validateQuiz`, so until it is redeployed
   "Continue online" with a 2/3/5/6-option quiz fails with `QUIZ_INVALID`. Check: create a room with a 6-option quiz on
   staging, then production, before the web deploy.
2. **Library Worker (downgrade guard) before the frontend**: from then on a schema-2 commit over a schema >= 3 head is
   refused with `QUIZ_INVALID` / `schema_downgrade`.
3. Then the web build. Distribution of the new content (connected rooms, public publishing) stays held by
   `NEW_CONTENT_DISTRIBUTION` / `SERVER_NEW_CONTENT` in `src/contracts/quiz.ts` until steps 1-3 are live. The
   multiple-correct release flips both to `true` (the guard is deployed); redeploy the Library and Rooms Workers
   before the web build that emits schema-3 `multi` questions, and keep unknown question types rejected/held.

## 1. Owner actions before the first deploy (in order)

1. Production currently runs without R2. The library has `TEXT_ONLY=1`, the production
   frontend build has `VITE_MQ_TEXT_ONLY=1` and the Worker has no `BLOB` binding. This
   mode is only for a deployment that has **never** used object storage. Check the
   database and prior deployments before initial activation. Never use it to recover
   from a bucket outage. Local images continue to work. Connected games and private
   sync accept text quizzes only. The committed production config enables the text-only
   public library (`PUBLIC_LIBRARY=1`, WAF rate limit on `/api/library/public/*`);
   pause it with `PUBLIC_LIBRARY=0` + redeploy or the D1 `pub_breaker` kill switch. Text-only
   activation:

   - Leave `PUBLIC_MEDIA=0` and do not bind `BLOB`. Set `PUB_KEY_SECRET` on the Worker
     (secret, never in the repo) before enabling; without it every public route is 404
     (fail closed). It keys the public `kh` pseudonyms, not storage, and is
     NON-ROTATABLE (back it up with `BFF_TOKEN_KEY`).
   - When the owner wants the public library, set `PUBLIC_LIBRARY=1` (or `allowlist`
     plus `PUBLIC_ALLOWLIST`) in the Worker env. Text quizzes then publish, discover,
     play/copy, report, moderate, erase and sweep from D1 with R2 off. Image-bearing
     publications remain refused (`MEDIA_NOT_ALLOWED`), no public image is stored or
     served, and the media routes stay 404.
   - The hourly cron still runs public reconcile/sweep and account erasure in text-only
     mode; only private media GC is skipped. There is no R2 write-ahead ledger in this
     mode, so the restore runbook's ledger replay applies only to a bucket-backed
     deployment. Public text rows in D1 are not treated as R2 history; `r2_used`,
     media balances/refs and `pub_media` still fail closed, and a bound `BLOB` still
     contradicts `TEXT_ONLY=1`.

2. For a fresh install, create the EU database once and commit its ID in
   `library/wrangler.jsonc`. The production database already exists.

   ```sh
   WR="bunx wrangler@4.172.1"
   $WR d1 create meowquiz-library --jurisdiction=eu
   ```

   To add images later, obtain billing approval first, provision the private EU bucket
   with `$WR r2 bucket create meowquiz-library --jurisdiction eu`, and bind it as
   `BLOB` with EU jurisdiction. In a reviewed release remove both text-only flags
   and replace the deploy guard with a check for the binding. Deploy the Worker first.
   Verify upload, authorized reads, room pins and erasure before deploying the UI.
   Once the bucket has been used, roll back with a media-capable Worker only.

   **Bootstrap before the deploy script checks its secrets.** For a new database, apply
   the additive schema first with `$WR d1 migrations apply meowquiz-library --remote -c library/wrangler.jsonc`.
   This creates `state`. For an existing database, check `$WR d1 migrations list meowquiz-library --remote -c library/wrangler.jsonc`
   and verify the schema and migration history before applying outstanding migrations.
   Stop on drift or untracked tables. The production database was provisioned ahead
   of the first Worker deployment. Reuse its existing receipt and Worker secret.

   Issue a receipt only once, before first use of a new or already provisioned **empty**
   installation. Independently verify the database was never restored, all application
   tables are empty, and the account's bucket inventory and deployment history confirm
   that no version ever used object storage. Empty tables alone cannot establish this.
   If history is unknown, the database was used, or a previous receipt is missing or
   mismatched, stop. Reconcile storage with the owner and keep erasure jobs pending.
   Never issue or replace a receipt during restore or to unblock a pending job.

   For an eligible installation generate 32 random bytes, encoded as unpadded base64url.
   Insert the value into D1 `state` as `text_only_receipt` using a parameterized insert
   without upsert. Set the identical value as the Worker secret `TEXT_ONLY_RECEIPT` via
   standard input before running the deploy script. Keep it out of arguments and logs.
   Confirm the secret name and a single receipt row of length 43 without printing the value.
   Before provisioning R2, permanently remove the secret and state row and exclude
   all pre-transition text-only Worker versions from rollback, including after D1 restore.

3. Secrets on the library Worker (names are checked by the script, values never):

   ```sh
   sudo cat /var/tmp/meowquiz-web.secret | $WR secret put OIDC_CLIENT_SECRET -c library/wrangler.jsonc
   printf 'k1:%s' "$(head -c 32 /dev/urandom | basenc --base64url -w0 | tr -d '=')" \
     | $WR secret put BFF_TOKEN_KEY -c library/wrangler.jsonc
   printf 'v1:%s' "$(head -c 32 /dev/urandom | basenc --base64url -w0 | tr -d '=')" \
     | $WR secret put ERASURE_PEPPER -c library/wrangler.jsonc                      # keys the erasure records, see 2a.5
   printf closed | $WR secret put PREVIEW_MODE -c library/wrangler.jsonc          # closed | allowlist | open
   printf '' | $WR secret put PREVIEW_ALLOWLIST -c library/wrangler.jsonc         # comma-separated subs
   printf '%s' "$(head -c 32 /dev/urandom | basenc --base64url -w0 | tr -d '=')" \
     | $WR secret put PUB_KEY_SECRET -c library/wrangler.jsonc                     # NON-ROTATABLE; back up with BFF_TOKEN_KEY
   ```

   `PREVIEW_MODE` missing, empty or unknown = closed; `allowlist` with an empty list = nobody. Token-key
   rotation: prepend a new `kid:key`, keep the old ones until a `BFF_FORCE_REFRESH_BEFORE` window has passed.

4. Register the redirect URI `https://quiz.alxnko.dev/api/auth/callback` on `meowquiz-web` at Auth.
5. Create production test accounts (named `test-*` in your notes) and put their subs in `PREVIEW_ALLOWLIST`.

### Observability and privacy

Workers Logs must not become a second analytics or PII sink. The committed configs keep app
console logs (fixed-name room metrics and class/code-only errors) but never invocation logs:

- `rooms/wrangler.jsonc`: `observability.enabled=true`, `redact_query_string=true`,
  `logs.enabled=true`, `logs.invocation_logs=false`; no log/trace destinations. Platform
  invocation logs would otherwise record request URLs/query strings and headers including IP.
- `library/wrangler.jsonc` and root `wrangler.jsonc`: `observability.enabled=false`; no persisted
  Workers Logs. If enabling the library later, set `invocation_logs: false`,
  `redact_query_string: true` and no destinations in the same reviewed change.
- No Logpush, Tail Worker, OpenTelemetry or other external log/trace destination is configured.

Owner live-dashboard verification (after each deployment or account setting change): in Cloudflare
dashboard -> Workers & Pages -> `meowquiz-rooms` -> Settings/Observability, confirm Workers Logs is
enabled as configured, invocation logs are off, query-string redaction is on, and no destination
is attached; check `meowquiz-library` and `meowquiz` remain disabled and account-level Logpush
does not export these Workers. Run one synthetic room action and confirm only fixed-name metric
lines appear (no URL, query string, IP/header, room id or quiz text). Retention is Cloudflare
account-controlled (currently up to 7 days); if the dashboard does not expose/honor these nested
settings, disable observability on that Worker and redeploy.

## 2. Deploy

```sh
bun run deploy:production      # scripts/deploy-production.sh
```

Order: preflight (HEAD == origin/main, clean tree, `CLOUDFLARE_*`, no placeholder, the seven secret names,
frozen install, `bun run build:production`) -> library (`d1 migrations apply --remote`, deploy, smoke) -> rooms
(deploy, smoke `/api/rooms/mine` 401 and `/api/join` 400) -> frontend (deploy, smoke `/`, `/remote`, `/viewer`)
-> prints the SHA and the three version ids for the wave ledger. Each smoke retries 6 x 5 s; a failure stops
the script and nothing later deploys. If the library is live but rooms or the frontend fail, the library is
dark (`PREVIEW_MODE=closed`) and the old frontend never calls it: fix forward or roll the library back.

The first deploy runs with `PREVIEW_MODE=closed` (dark). Flipping it to `allowlist` is a separate, explicit
owner step: `printf allowlist | $WR secret put PREVIEW_MODE -c library/wrangler.jsonc`.

Auth CORS: `quiz.alxnko.dev` is NOT added to Auth's credentialed CORS. Browsers reach Auth only by top-level
redirects; the library Worker reaches it server to server.

### 2a. Lifecycle receiver and fresh installation order

Production bootstrapped the library, rooms and frontend at `c5d2197` with access closed.
The current library configuration assumes the rooms Worker exists. For a fresh installation,
first deploy the library without the ROOMS service binding, lifecycle Custom Domain and
LIBRARY_LIFECYCLE_RECEIVER flag. Keep PREVIEW_MODE closed. Deploy rooms against that library,
confirm Auth registration as described below, then deploy the full library configuration.
Routine deployments retain the binding and receiver.

1. Migration `0003_lifecycle_receiver.sql` (final number: it was edited in place before any D1 was provisioned, so no database has an older 0003) is applied by the normal
   `d1 migrations apply`. The purge/revoke jobs need it: without it a received event fails with a 5xx and Auth retries.
2. Once rooms exists, the second library deployment uses the three active entries in `library/wrangler.jsonc`: the `ROOMS` service binding (`meowquiz-rooms`, default
   entrypoint), the Custom Domain of the lifecycle host (owner question 10, default `quiz-lc.alxnko.dev`; a
   Custom Domain, not a route: Auth's same-zone `fetch` cannot reach a Worker route) and the flag var. On that host
   the Worker answers ONLY `POST /oidc/backchannel-logout` and `POST /oidc/security-events`; `/api/*` is 404 there.
3. Auth side (not code in this repo): append the host to `LIFECYCLE_RECIPIENT_HOSTS`, insert the `lifecycle_recipients`
   row for the `meowquiz-web` client as `pending` with the two URIs (workers/auth runbook "Register a recipient"), and
   flip Auth `LIFECYCLE_EVENTS` only after the Meowsenger receiver's own acceptance. Auth then sends the verification
   event; this receiver echoes `state` (202) and the recipient becomes `verified`.
4. Without the `ROOMS` binding the code still erases the library data; the purge job stays open
   (`SELECT phase, cursor FROM lifecycle_jobs WHERE kind='purge' AND phase <> 'done'`: `cursor` NULL = rooms not
   confirmed) and the cron logs `lifecycle_job_failed purge rooms` (counts only, never a sub) every hour until the
   binding exists. A revoke behaves the same (`SELECT sub, attempts FROM lifecycle_revokes WHERE done_at IS NULL`).
5. Retention and what is stored (for the privacy policy). The inbox and finished revokes are kept 8 d, finished
   purge jobs 30 d. `erased_subjects` holds ONE minimal, non-reversible, keyed record per erased account:
   `v1:<hex>` = HMAC-SHA256(`ERASURE_PEPPER` key `v1`, `"meowquiz-erased\0" + sub`) and the erase time. It is not the
   account id and cannot be reversed without the secret; its only purpose is to stop a deleted account from being
   recreated by an older recoverable database (D1 Time Travel restore). Retention: as long as an older database
   could resurrect the account, i.e. the documented recovery horizon = D1 Time Travel window (7 d on the Free plan,
   30 d paid) so **35 d** from the erase, and never pruned sooner. No code prunes it today (tiny rows); a future
   prune must use `erased_at < now - 35 d` at the earliest. The pepper has the same horizon: keep every key a record
   was written under (`ERASURE_PEPPER` = `v2:...,v1:...`, newest first, lookups try all); dropping a key forgets those
   records. Rotation = PREPEND a new `vN:` entry, never replace or remove one, and never reuse a kid (a duplicate kid is
   rejected as invalid). Validate the new value (distinct kids, each key >= 32 bytes base64url) BEFORE `secret put`: a
   malformed value makes every path answer 503. A raw `sub` is still required, and only for the duration of the work, in: `sessions`/`accounts`/content rows
   until the purge removes them, `lifecycle_jobs.sub` and `lifecycle_revokes.sub` (the job's own key; pruned 30 d / 8 d),
   and the rooms RPC (`accountRemoved`), because rooms owns its own raw-sub rows (`owners`, `creates`) and permanent
   `erase` rows (see ROOMS-LIFECYCLE.md). Those cannot use a keyed id: a lookup by account must find them.
6. Logout tombstones sessions (`revoked_at` set, `refresh_enc` emptied; amended R10): 401 SESSION_ENDED until a
   purge arrives, 410 ACCOUNT_GONE after it, in either order. The 20-session cap counts live rows only.
7. Host rule and fail-closed configuration (owner decisions, Addendum 8). Hosts are matched exactly: `APP_ORIGIN`
   (`quiz.alxnko.dev`) serves ONLY the app API (`/api/*`); `LIFECYCLE_ORIGIN` (`quiz-lc.alxnko.dev`) serves ONLY the two
   receiver paths; every other host, and every other path on either, is 404. Production (any `ENVIRONMENT` other than
   `test` / `development`; `wrangler.jsonc` deliberately does not set it) FAILS CLOSED: when `APP_ORIGIN`,
   `LIFECYCLE_ORIGIN` (valid https, a different host), `AUTH_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`,
   `BFF_TOKEN_KEY` or `ERASURE_PEPPER` is missing or malformed, every path answers 503 `{"code":"MISCONFIGURED"}` and
   logs `config_invalid <NAMES>` (names only, never values); the cron then runs only the lifecycle jobs. So the
   `ERASURE_PEPPER` secret MUST exist before the deploy (the script's preflight checks the name). Local dev is the only
   exception: `ENVIRONMENT=test|development` relaxes missing values (no host rule without `APP_ORIGIN`, raw-sub erasure
   ids without a pepper, an unparsable `APP_ORIGIN` is 404 never 500). `wrangler dev` on `localhost:8787` needs
   `--var ENVIRONMENT:development --var APP_ORIGIN:http://localhost:8787`.
8. Cron budget (Workers Free: 50 subrequests per invocation). ONE shared budget of 48 per scheduled run: lifecycle jobs
   first (ceiling 20), then session-token revocation retries (ceiling 21 = 1 select + 10 x fetch+write), then the
   housekeeping (tombstone prune, expired sessions, media GC) from what is left, so deletion/revocation capacity is
   reserved and GC only uses the remainder.
9. Operating the jobs. A failing job backs off exponentially (1 min doubling to 6 h), after 14 failures it is
   escalated (`lifecycle_job_escalated purge <phase>` / `revoke rooms` in the logs: alert on it) and parked: it keeps
   retrying, daily. Every cron run that has open work logs
   `lifecycle_status purge_pending=.. purge_failing=.. purge_parked=.. purge_oldest_s=.. revoke_pending=.. ...`
   (counts and ages only). An account is erased only when its purge job is `done`; until then it is pending, never
   reported complete. Owner-only operator tools (they use your Cloudflare credentials; output is counts only):
   `bun tools/lifecycle-ops.ts status --remote` and `bun tools/lifecycle-ops.ts requeue --remote` (every open job due now, streak reset;
   add `--local` for the local D1).

## 3. Smoke checklist (non-destructive, production test accounts only)

1. Routing: `curl -si https://quiz.alxnko.dev/api/auth/session` is the library JSON (401), and
   `/api/rooms/mine` is the rooms 401 `UNAUTHENTICATED`.
2. Gate: with `PREVIEW_MODE=allowlist`, a non-listed account lands on `/?preview=denied` with NO cookie; a
   listed one signs in. Removing a sub from the list turns its existing session 403 `PREVIEW_ONLY`.
3. Cookies: `__Host-mq_sid` is `HttpOnly; Secure; SameSite=Lax; Path=/`, no Domain; no token in JS, URLs or storage.
4. CSRF: a cookie non-GET without `x-mq-csrf`, or with a foreign Origin, is 403; a cookie WebSocket upgrade
   without the exact Origin is not privileged.
5. Rooms: create a room (2 active per account), pair a display, sign out in another tab (the privileged socket
   closes `4401` within a minute, a command is refused at once), sign in again (the device rebinds).
6. Library journey: create, edit, sync to a second profile, conflict copy, delete, restore.
7. Request budget: measure 1, 5 and 20 viewers and record the numbers (the design leaves them UNVERIFIED).

## 4. Restore and code rollback

- Rollback of code: `wrangler rollback -c library/wrangler.jsonc`; the schema is additive. WARNING: code from before
  the lifecycle receiver cannot read the HMAC erasure rows (`v1:<hex>`): rolled back past it, an erased account answers
  401 instead of 410 and the recreate/restore guards are OPEN. Roll back past it only with `PREVIEW_MODE=closed` (section 5)
  and re-deploy forward before reopening.
- WARNING (public library, migration 0004): apply 0004 BEFORE deploying code that has the public erase cascade: Phase A
  and the purge job run `DELETE`/`UPDATE` on `pub_*` tables, so on a database without 0004 the receiver batch fails
  (Auth's outbox retries; nothing is lost, but erasure waits). Rolled back to code WITHOUT the cascade, purges that
  arrive are applied without it: the publisher's listings stay live (the old code compares raw subs against the keyed
  record). After rolling forward, the hourly cron walks the purge job rows (kept 30 d after done, watermark
  `state.pub_purge_mark`) and re-applies the cascade, so a purge that arrived while rolled back is healed, but ONLY
  within that 30 d, and listings stay public until the first cron after the roll-forward. Keep `PUBLIC_LIBRARY=0`
  for the whole rolled-back period.
- D1 restore (Time Travel): first set `LIBRARY_READONLY=1`; restore; then run
  `UPDATE accounts SET gen = lower(hex(randomblob(16)));` (R6; gen is a random string: forces every client to re-scan, nothing replays stale cursors);
  set `BFF_FORCE_REFRESH_BEFORE=<now ms>` so sessions re-check Auth (erasures may have happened);
  clear `LIBRARY_READONLY`. Also set `PUBLIC_LIBRARY=0` for the restore and lift it only after the steps below
  (see docs/PUBLIC-LIBRARY.md, Restore). `erased_subjects` holds keyed ids and cannot be turned back into subs, so
  the erasures since the restore point must be re-delivered by Auth (its purge SET outbox, each reopens that
  account's purge job and re-runs the public cascade with the raw sub). UNVERIFIED: whether Auth can re-mint those
  SETs: `library/lifecycle/token.ts` rejects a token whose `exp` is past (plus skew) and one with a lifetime over the
  maximum, so a stored old SET is refused and Auth must issue fresh ones. Until that is confirmed, treat every
  account erased after the restore point as NOT erased in the public library (a listing of it is public again, its
  job row and keyed record were rolled back with everything else) and keep `PUBLIC_LIBRARY=0`.

## 5. Rollback (does not depend on `wrangler rollback` reverting routes)

1. KILL SWITCH, no code deploy: `printf closed | $WR secret put PREVIEW_MODE -c library/wrangler.jsonc`. Run it
   BEFORE and AFTER any library `wrangler rollback` (UNVERIFIED whether a rollback restores that version's
   secret values, so the second `secret put`, which creates a new version on top, is mandatory). Every login,
   private library call and privileged room path is denied at once; viewers of running rooms keep only what they have.
   Public anonymous routes (`/api/library/public/*`) bypass `PREVIEW_MODE` while `PUBLIC_LIBRARY=1`: also set
   `PUBLIC_LIBRARY=0` (config redeploy) or insert D1 `state('pub_breaker','1')` (503 everywhere, see PUBLIC-LIBRARY.md)
   to stop public serving immediately. For rollback deploys, pass `VITE_MQ_OPEN=0` (the deploy script defaults 1)
   so the restored build hides sign-in entries again; direct `build:production` does not set `VITE_MQ_OPEN`.
   `ROOMS_PAUSED=1` and `ARENA_ENABLED=0` (rooms vars, redeployed) also stop room creation; `build:production`
   hardcodes `VITE_MQ_ARENA=1 VITE_MQ_PUBLIC=1`, so a server-only rollback leaves UI entries visible until the
   frontend is rebuilt (server gates still fail closed).
2. Then `wrangler rollback` per Worker in REVERSE order: frontend, rooms, library. D1 changes are additive (but see
   section 4: pre-receiver library code cannot read the HMAC erasure rows); DO
   SQL schema changes are safe because no production room existed before the first deploy.
3. A route that misbehaves: deploy the previous commit's config without it, confirm with
   `GET /api/auth/session`. Record on the first deploy whether `wrangler rollback` also reverts triggers.

After production acceptance (owner): delete `meowquiz-rooms-staging` and `meowquiz-library-staging`, the staging
D1 (after confirming it is empty) and the staging R2, and set the public `meowquiz` client at Auth to disabled.

## 6. UNVERIFIED (check before relying)

Rate Limiting binding on the Free plan (none is used; no rate limiting is implemented), jurisdictional
D1/R2 free-tier status, total cron-trigger count against the account budget (library adds one: `17 * * * *`),
whether `CF-Connecting-IP` is available for bucketing, where D1 Time Travel/logs are shown, and whether a
service-binding RPC call counts as an extra billed request.

R2 object keys are `lib/<sha256(sub)[0:32]>/m/<name>`: no key carries the account id.
Under `LIBRARY_READONLY=1` `/changes` answers 503 `READ_ONLY` (clients back off, nothing is removed).

## Frontend-only deploy script (`scripts/deploy.sh`)

`scripts/deploy.sh` (build and deploy the frontend only) stays until the first production deploy
(`scripts/deploy-production.sh`) is accepted, so `main` can still ship the frontend meanwhile. It is
deleted after production acceptance (design Addendum 6). `deploy-production.sh` is additive and does
not replace it before then.
