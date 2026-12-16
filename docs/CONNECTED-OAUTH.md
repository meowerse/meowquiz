# Connected rooms: auth, configuration and limits

Rooms authenticate with the library's BFF session. There is no browser PKCE client, no bearer token and no
OIDC verifier in the rooms Worker (retired by the 2026-12-10 production consolidation). The one OAuth client
is the confidential `meowquiz-web`, used server-side by the library Worker (`library/bff/*`); the browser only
holds an HttpOnly `__Host-mq_sid` cookie. Deploy and rollback: `docs/LIBRARY-DEPLOY.md`.

## Rooms Worker configuration (`rooms/wrangler.jsonc`)

| Var / binding     | Production value                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `ENVIRONMENT`     | `production`                                                                                                 |
| `ROOM_AUTH`       | `bff`. `synthetic` exists only for `dev`/`test` (the test harness passes it with `--var`)                    |
| `ALLOWED_ORIGINS` | `https://quiz.alxnko.dev` (exact; a WebSocket upgrade and every cookie non-GET need it)                      |
| `ROOMS_PAUSED`    | `0`; `1` makes room creation answer 503 (running rooms continue)                                             |
| `ARENA_ENABLED`   | `1`; `0` makes Arena creation answer 503 (running Arena rooms continue)                                      |
| service `SESSION` | `meowquiz-library`: RPC `resolve`, `check`, and the room media trio `pinMedia`/`unpinMedia`/`readMedia` only |

`bff` mode without `SESSION` or `ALLOWED_ORIGINS` answers 503 on every route (fail closed).

## Browser build

`bun run build:production` (`VITE_MQ_CONNECTED=1 VITE_MQ_LIBRARY=1 VITE_MQ_TEXT_ONLY=1 VITE_MQ_ARENA=1 VITE_MQ_PUBLIC=1`) is the single production build; the deploy script sets `VITE_MQ_OPEN=1` by default for visible sign-in.
The current D1-only deployment supports text quizzes and rejects room media. Media-enabled
installations require the R2 binding and a matching frontend build, as described in LIBRARY-DEPLOY.md.
The build controls whether sign-in links are visible. Sign-in is a top-level redirect to
`/api/auth/login?return=...` (`fresh=1` forces a new password entry for the owner seat). The CSP has no Auth
origin: Auth is reached by redirects and by the library Worker only.

For public activation `scripts/deploy-production.sh` defaults `VITE_MQ_OPEN=1`, so Library/Board show sign-in
without `/?preview=1`; pass `VITE_MQ_OPEN=0` for a rollback build. Server access still follows `PREVIEW_MODE`
(`open` for ordinary accounts, `allowlist` or `closed` for kill switch). The preview query only changes visibility;
the Worker enforces access. Anonymous public-library text routes are separately governed by `PUBLIC_LIBRARY` and bypass `PREVIEW_MODE` when enabled.

`bun run e2e:connected` builds with `VITE_MQ_CONNECTED=1` and `VITE_MQ_SYNTHETIC=1` itself and runs the
synthetic mode (Authorization header, `x-synthetic-fresh`), never the production path.

## Create contract

`POST /api/rooms` needs the `x-device-token` header (an owner device token the client generated, 43 base64url
chars) and `createKey` in the body (22 base64url chars). The same key and token return the same room; the same
key with another token is `409 CONFLICT`. At most 2 active rooms per account (`409 ROOM_LIMIT`; a claim that
has no room yet counts). A refused create frees its claim.

## Known limits

- Connected mode (host and display) is browser only. The desktop app stays offline-only.
- Owner decisions O2/O3 (2026-12-10, binding). O3: account deletion or revocation closes and wipes the
  account's rooms at once (`rooms/lifecycle*.ts`; see docs/ROOMS-LIFECYCLE.md); the 24 h idle/hard expiry is only
  the last-resort fallback. O2: a verification outage lets bound devices continue for at most 5 minutes from
  their last successful check, then commands pause (retryable).
- Cancelling the display-side confirm step does not remove the device the code created (a viewer device cannot
  revoke itself). It stays unattached and invisible to players; the host can revoke it, and it dies with the room.
- Team names typed for a room are stored server-side (the quiz content is uploaded on purpose).
- The command log is pruned by count AND age: rows beyond the newest 256 are deleted only when also older than
  one hour (`LIMITS.replayMs`), so a retry after a long outage stays replayable.

## Room media

A connected game shows the owner's library images; nothing is copied into the room and the stored quiz text
is never rewritten (the room revision still equals the library content hash).

- **Create.** `POST /api/rooms` pins every `[[img:<name>]]` of the quiz (text, answer, options and presenter
  notes) with `SESSION.pinMedia(sub, roomId, names, until)` BEFORE the Room exists. A name that is not a library
  `MediaName`, or more than 64 names, is 422 `QUIZ_INVALID`. A missing object is 409
  `{error:"MEDIA_MISSING", missing:[...]}`: upload through `PUT /api/library/v1/media/:name`, retry with the SAME
  `createKey` (the claim is kept and addresses the same room). A text-only quiz makes no pin call. Pins expire at
  `now + hardMs + closeDeleteMs`; the Room unpins on close and expiry (best effort).
- **Read.** `GET /api/rooms/:id/media/:name` with the `x-device-token` header (no URL credential, no bucket URL).
  The Room allows a name only if it occurs in the projection built for that device's role right now: a viewer or
  display gets the open question's text and option images and the answer image only after reveal, never presenter
  notes; an operator, owner or co-host gets every image of the quiz. Every refusal is the same 403. Caps: 5,000
  audience reads per room lifetime (DO SQL `media_budget`), 2,000 privileged-device reads (`media_budget_priv`, a separate pool) and 120 per device per minute (DO memory).
- **GC.** The library media GC checks live pins (`until > now`) at mark and at claim, so a pin that races a claim
  wins; a pin also rescues a `gc_at` row. Purge Phase B calls the entry RPC `deletePins(sub)` (`Library.deletePins`); the hourly GC
  also deletes the pins of any erased subject, so a lost call is repaired.
