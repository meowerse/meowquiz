# Cloud library: deploy runbook (staging first)

Spec: `meowverse-design/2026-12-08-cloud-library-contracts.md` (Review round 2 rules R1-R12 win).
Nothing here is run by the builder. The orchestrator/owner runs it. The migration number `0001_init`
is PROVISIONAL (renumber at integration). Library UI ships behind `VITE_MQ_LIBRARY` (staging build sets it).

Never put a secret on a command line, in a file in the repo, or in a log. Wrangler is pinned like
`scripts/deploy-staging.sh`: `WR="bunx wrangler@4.171.1"`. `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` come from the environment.

## 0. Routing (why it is shaped this way)

Staging has ONE browser origin, the rooms-staging workers.dev origin (the only registered Auth redirect:
`https://meowquiz-rooms-staging.alxnko.workers.dev/api/auth/callback`). workers.dev has no routes, so the
library Worker (`meowquiz-library-staging`) is reached through a service binding `SESSION` from a
staging-only rooms entry (`rooms/entry.staging.ts`) that forwards `/api/library/*` and `/api/auth/*`
(`run_worker_first:["/api/*"]` makes every /api call hit it first; no route precedence involved).
The same binding serves the `resolve(cookie, origin)` RPC for the flagged rooms cookie principal.
The library Worker must therefore be deployed BEFORE rooms-staging.

Production: the library Worker has no routes. At activation add routes `quiz.alxnko.dev/api/library/*`
and `quiz.alxnko.dev/api/auth/*` (most specific wins over the rooms route) and add the `SESSION` service
binding to `rooms/wrangler.jsonc`. Not done now: the prod redirect URI is not registered at Auth, and a
missing service target may fail the rooms deploy (unverified).

## 1. Create resources (staging, then prod later)

```sh
WR="bunx wrangler@4.171.1"
$WR d1 create meowquiz-library-staging --jurisdiction=eu     # prints database_id
$WR r2 bucket create meowquiz-library-staging --jurisdiction eu
$WR r2 bucket list --jurisdiction eu                          # VERIFY the bucket is listed here
```

Paste the printed `database_id` into `library/wrangler.staging.jsonc` (replacing
`REPLACE_WITH_D1_CREATE_OUTPUT`). Commit that one-line change. The R2 binding carries
`jurisdiction: "eu"` in config (the wrangler dry run shows `(eu)`). For D1 the config `jurisdiction`
only applies to auto-provisioning, so the D1 location comes ONLY from the `--jurisdiction=eu` flag above:
confirm it in the create output / dashboard. UNVERIFIED: free-tier availability of jurisdictional D1/R2.

Prod later: same with names `meowquiz-library` and `library/wrangler.jsonc`.

## 2. Apply the schema

```sh
$WR d1 execute meowquiz-library-staging --remote -c library/wrangler.staging.jsonc --file library/schema.sql
# or: $WR d1 migrations apply meowquiz-library-staging --remote -c library/wrangler.staging.jsonc
$WR d1 execute meowquiz-library-staging --remote -c library/wrangler.staging.jsonc \
  --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
```

Expect: accounts, erased_subjects, lifecycle_inbox, lifecycle_jobs, media, media_refs,
pending_revocations, quizzes, revisions, sessions, state (all tables exist now, including the
erasure ones; F2 fills them).

## 3. Secrets

```sh
# Client secret: piped from the root-only file, never echoed, never read into a shell variable.
sudo cat /var/tmp/meowquiz-web.secret | $WR secret put OIDC_CLIENT_SECRET -c library/wrangler.staging.jsonc
# Token-encryption keyring: kid:base64url(32 random bytes). One key to start.
printf 'k1:%s' "$(head -c 32 /dev/urandom | basenc --base64url -w0 | tr -d '=')" \
  | $WR secret put BFF_TOKEN_KEY -c library/wrangler.staging.jsonc
```

Rotation: prepend a new `kid:key`; old keys stay listed so old `refresh_enc` still decrypts; drop an old
key only after a `BFF_FORCE_REFRESH_BEFORE` window. Optional vars: `LIBRARY_READONLY=1`,
`BFF_FORCE_REFRESH_BEFORE=<ms epoch>` (set with `--var` at deploy; remove after).

## 4. Deploy staging (library FIRST)

```sh
$WR deploy -c library/wrangler.staging.jsonc
# then, from a clean checkout equal to origin/main (script enforces it):
VITE_MQ_OIDC_CLIENT_ID=<connected client id> scripts/deploy-staging.sh
```

`scripts/deploy-staging.sh` builds with `build:staging` (sets `VITE_MQ_LIBRARY=1`) and deploys
`rooms/wrangler.staging.jsonc` (entry `entry.staging.ts`, binding `SESSION` to
`meowquiz-library-staging`). To exercise the cookie principal for rooms, add
`--var ROOM_AUTH:oidc+bff` (the SESSION binding and `ALLOWED_ORIGINS` are already present); default is unchanged.

## 5. Staging smoke checklist (ORIGIN=https://meowquiz-rooms-staging.alxnko.workers.dev)

1. C25 routing: `curl -si $ORIGIN/api/auth/session` returns the library JSON (`401`/signed-out
   body), NOT the rooms 404/401; `curl -si $ORIGIN/api/rooms/mine` still 401 (rooms); `/` 200.
2. Login: open `$ORIGIN/`, library bar offers Sign in; redirect goes to `auth.alxnko.dev` with
   `client_id=mw_1659b4776b90452887c1b7ee8992af02`, `code_challenge`, `state`; callback lands back signed in.
3. Cookies (devtools): `__Host-mq_sid` is `HttpOnly; Secure; SameSite=Lax; Path=/` with no Domain;
   the `__Host-mq_tx_*` transaction cookie is gone after callback; no token appears in JS, URLs or localStorage.
4. CSRF: `curl -X POST $ORIGIN/api/library/quizzes/<uid>` with the cookie but no `x-mq-csrf` or a foreign
   Origin gets 403.
5. Journey: create a quiz, edit, see it sync (`/api/library/usage` shows count 1); second browser profile
   signs in the same account and receives it; edit both offline then reconnect gives a conflict copy;
   delete on one removes on the other; restore a revision from History.
6. Sign out: choose "Remove from this device" and "Lock"; local data behaves per policy and the cloud space
   is not left listed unlocked.
7. Refresh: wait for access-token expiry (or set `BFF_FORCE_REFRESH_BEFORE`), next call still succeeds with a
   single refresh (check `wrangler tail meowquiz-library-staging` for one refresh, no reuse revocation).
8. 410 ACCOUNT_GONE: after an Auth deletion test account, the client shows the gone state and drops the space.
9. Flag off: the same app built without `VITE_MQ_LIBRARY` shows no library UI and no `/api/library` string.

## 6. Restore and rollback

- Rollback of code: `wrangler rollback -c library/wrangler.staging.jsonc`; the schema is additive.
- D1 restore (Time Travel): first set `LIBRARY_READONLY=1`; restore; then run
  `UPDATE accounts SET gen = lower(hex(randomblob(16)));` (R6; gen is a random string: forces every client to re-scan, nothing replays stale cursors);
  set `BFF_FORCE_REFRESH_BEFORE=<now ms>` so sessions re-check Auth (erasures may have happened);
  clear `LIBRARY_READONLY`. F2 re-applies the erased-subject list from Auth after restore.

## 7. Activation gate (production)

Staging smoke 1-9 green; Auth prod redirect URI registered for `https://quiz.alxnko.dev/api/auth/callback`;
prod D1/R2 created with jurisdiction; secrets set; routes and prod `SESSION` binding added in one reviewed
change; deploy library, then rooms, then app with `VITE_MQ_LIBRARY=1`.

## 8. UNVERIFIED (check before relying)

Rate Limiting binding on the Free plan (none is used; no rate limiting is implemented), jurisdictional
D1/R2 free-tier status, total cron-trigger count against the account budget (library adds one: `17 * * * *`),
whether `CF-Connecting-IP` is available for bucketing, where D1 Time Travel/logs are shown, and whether a
service-binding RPC call counts as an extra billed request.

R2 object keys are `lib/<sha256(sub)[0:32]>/m/<name>`: no key carries the account id.
Under `LIBRARY_READONLY=1` `/changes` answers 503 `READ_ONLY` (clients back off, nothing is removed).
