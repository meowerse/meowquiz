# Connected rooms: OAuth client registration and deploy notes

Nothing here is registered or deployed. This is the exact list the owner needs. The code
lives in `rooms/verifier.ts` (server) and `src/sync/connected/auth.ts` (browser).

## 1. OAuth client for the host app (Meowerse Auth)

| Field             | Value                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| Client type       | public (no secret), PKCE S256 only                                                                   |
| client_id         | owner's choice, e.g. `meowquiz`; the SAME value goes into `AUTH_CLIENT_ID`                           |
| Redirect URI      | `https://quiz.alxnko.dev/` (exact, with the trailing slash)                                          |
| Scopes            | `openid` (no `profile`, no `email`: the room needs only `sub`)                                       |
| Grant types       | `authorization_code`                                                                                 |
| Token auth method | `none`                                                                                               |
| Extra             | the Auth `CORS_ORIGINS` must include `https://quiz.alxnko.dev` (the browser calls `/token` directly) |

Staging: add the staging origin as a second redirect URI and CORS origin, or register a
separate staging client and put its id into `rooms/wrangler.staging.jsonc`.

Behaviour the Auth worker must support (already does, verify at registration):

- Issuer `https://auth.alxnko.dev` equals the `iss` of the tokens (the SDK README still says
  `eu.org`, which is stale). Fixed access-token audience `https://api.meow.alxnko.dev`; the
  rooms Worker also requires `client_id` to equal ours, because that audience is shared by every
  Meowerse app.
- Owner recovery sends `prompt=login&max_age=0`; the returned id_token must carry `auth_time`
  and `at_hash`. The Worker accepts it only within 300 s and only for the same account.
- Access tokens last 15 minutes and live in memory only (no refresh token in the browser). A
  host whose token expired signs in again; a running game uses device tokens and is unaffected.
  A pairing claim from a display (Flow A) needs a valid token at that moment.

## 2. Rooms Worker configuration

| Var                 | Staging / production value                                             |
| ------------------- | ---------------------------------------------------------------------- |
| `ROOM_AUTH`         | `oidc` (synthetic is refused outside `dev`/`test`)                     |
| `AUTH_ISSUER`       | `https://auth.alxnko.dev`                                              |
| `AUTH_RESOURCE_AUD` | `https://api.meow.alxnko.dev`                                          |
| `AUTH_CLIENT_ID`    | the client id from section 1 (empty = every request answers 503)       |
| `ALLOWED_ORIGINS`   | exact browser origins, comma separated, e.g. `https://quiz.alxnko.dev` |

Browser build (Vite env at build time):

| Env                      | Meaning                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `VITE_MQ_CONNECTED=1`    | **Master switch, default OFF.** Exactly the string `1` turns connected mode on       |
| `VITE_MQ_OIDC_CLIENT_ID` | the client id from section 1 (empty: "Connect displays" shows the offline-only note) |
| `VITE_MQ_OIDC_ISSUER`    | optional, default `https://auth.alxnko.dev`                                          |

Without `VITE_MQ_CONNECTED=1` the build has no "Connect displays" button, `/viewer` ignores
`#join`, `#connect` and a stored pairing (it is always the local projector), and the connected
code is compiled out: no `/api/rooms` or `auth.alxnko.dev` call is possible (`bun run build`
fails via `tools/check-no-synthetic.ts` if either string leaks into `dist/`). For staging use `bun run build:staging` (section 3); it fails when the client id is empty.

`bun run e2e:connected` builds with `VITE_MQ_CONNECTED=1` and `VITE_MQ_SYNTHETIC=1` itself.

## 3. Staging (one command)

One Worker, `meowquiz-rooms-staging` (`https://meowquiz-rooms-staging.alxnko.workers.dev`), serves
the static app and the rooms API on `/api/*`, same origin (`rooms/wrangler.staging.jsonc`: assets
from `dist-staging`, `run_worker_first: ["/api/*"]`, own Durable Objects, never routed to
`quiz.alxnko.dev`). The staging redirect URI is the origin with a trailing slash, and the Auth
`CORS_ORIGINS` must include it (section 1).

```sh
export VITE_MQ_OIDC_CLIENT_ID=<client id>   # public id; CLOUDFLARE_API_TOKEN/ACCOUNT_ID also in env
bun run deploy:staging                       # scripts/deploy-staging.sh
```

It refuses to run with an empty client id, off a dirty tree or a HEAD that is not `origin/main`;
builds `dist-staging` (`tools/build-staging.ts`: `VITE_MQ_CONNECTED=1`, never synthetic sign-in);
deploys with `--var AUTH_CLIENT_ID` and `--var ALLOWED_ORIGINS` from env (no ids are committed);
then checks the live origin (`/` is 200, `/api/rooms/mine` without a token is 401, so 503 would
mean the client id was not applied) and prints the version id.

- Guards: `tools/check-no-synthetic.ts --target production` (the `bun run build` default) still
  forbids synthetic and `/api/rooms` / `auth.alxnko.dev` strings in `dist/`; `--target staging`
  (run by the staging build) forbids synthetic only.
- CSP: the staging build rewrites only `connect-src` in `dist-staging/_headers`, swapping
  `wss://quiz.alxnko.dev` for the staging host (Auth stays). `public/_headers`, the production CSP,
  gains no staging origin.
- Local check without deploying: `bun run build:staging && bun run smoke:staging` (needs the client
  id in env; runs `wrangler dev` on the staging config and a headless browser; fails on any
  console or CSP error).

## 3a. Deploy checklist (owner)

1. Register the client (section 1). Do not reuse a production client.
2. `bun run deploy:staging` (section 3). Production (`rooms/wrangler.jsonc`) has no route and
   `workers_dev: false` on purpose: add the `quiz.alxnko.dev/api/*` route only when you decide to
   go live. The production CSP already allows `wss://quiz.alxnko.dev` and `https://auth.alxnko.dev`.
   Deploy the rooms Worker BEFORE the client (static assets): the new client sends a game
   `seed` on room create and calls `operators/self`; an old Worker rejects the seed (`BAD_MESSAGE`)
   and has no such route (404). Old clients keep working against the new Worker.
3. Verify the production bundle is clean: `bun run build` runs `tools/check-no-synthetic.ts`.
4. Smoke on staging with a real account: create a room, pair a display, recover.
5. Before enabling for real users, update the privacy text: team names typed for a room are
   stored server-side (as is the uploaded quiz content), unlike offline play.

## 4. Known limits

- Access tokens are stateless in the rooms Worker: a token revoked at Auth works for up to 15
  minutes. It only gates create, recover, co-host redeem and pairing claim.
- Connected mode (host and display) is browser only. The desktop app stays offline-only, so its
  CSP has no room or Auth origins; running the display side in Tauri is a later change.
- Cancelling the display-side confirm step does not remove the device the code created (a
  viewer device cannot revoke itself: hash-only pairing leaves it no authenticated channel before
  it attaches). It stays unattached and invisible to players; the host sees it in the displays list
  and can revoke it, and it dies with the room.
- Team names typed for a room are stored server-side (the quiz content is uploaded on purpose).

## 5. Deviation from the contract (section 2.2)

The command log is pruned by count AND age: rows beyond the newest 256 are deleted only when
they are also older than one hour (`LIMITS.replayMs`). The contract said count only. The age
floor keeps an idempotent retry of a command after a long outage replayable; the log stays small
because the rate limits bound the commands per hour.
