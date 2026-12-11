# Rooms lifecycle: account removal (O3) and bounded Auth-outage grace (O2)

Owner decisions: roadmap Addendum 7. Code: `rooms/lifecycle.ts` (policy + durable job table),
`rooms/lifecycle-worker.ts` (sweep, RPC, R11 guard), `rooms/room-do.ts` (`/erase`, grace),
`library/lifecycle-rooms.ts` (delivery from the library).

## O3 account deletion / revocation

- Rooms Worker RPC (service binding `ROOMS`, entrypoint `accountRemoved({sub, kind, revokedBefore?})`,
  `kind` = `erase` | `revoke`). It records a durable job in the Registry (`lifecycle` table, one row per
  account) BEFORE touching any room, then sweeps: per room `POST /erase` -> close every socket, refuse every
  command, unpin library media (best effort: a failure is reported as `unpinFailed` and never keeps the private data;
  `deletePins(sub)` on an erase and the pin expiry cover the pins), delete Registry routes and all Room
  Durable Object state (private quiz, notes, devices, codes). Returns `{rooms, closed, failed}`.
- `erase` takes every room of the account. `revoke` takes only rooms registered at or before `revokedBefore`
  (so `revokedBefore = 0` erases nothing), and `deletePins(sub)` runs for an erase only: a room created by a
  session NEWER than `revokedBefore` is never erased, also not by a retry of an open job. A room an old session
  created after the cutoff is not swept; its devices end through the per-device session check (`ended`).
- Idempotent (a replay erases nothing twice; `erase` is sticky, `revoked_before` only grows). A failed room
  keeps the job open with exponential backoff (30 s .. 1 h); the rooms cron (`*/5`) retries open jobs.
- `sub -> rooms`: the Registry `owners` table plus pending `creates` claims. A create racing the sweep: `addOwner`
  answers `true` for an ERASED account and the Worker sweeps again and answers 404.
- R11 at the identity seam (`guarded`): an erased account, or a session created at or before `revoked_before`, is
  no principal on any rooms route (create, join, recovery, WebSocket upgrade). `erase` rows are permanent (rooms keeps the raw sub: its lookups are by account),
  `revoke` rows are pruned after 90 days.
- Library delivery: `removeAccountRooms(env, store, input)` calls `ROOMS.accountRemoved` then
  `store.deletePins(sub)`; it throws unless both succeeded (the caller's durable job retries).
- Backstops that stay: `SESSION.check` answering `gone` ends an active room within 60 s; the 24 h expiry.
- **Library receiver (was the BLOCKER, closed)**: `library/lifecycle/receiver.ts` verifies Auth's back-channel logout
  and `account-purged` events and writes `erased_subjects` / the revoke row plus a durable job; `jobs.ts` calls
  `removeAccountRooms` (erase => `ROOMS.accountRemoved` + `deletePins`; revoke => rooms revoke only, with
  `revokedBefore = (toe + 60 s)` in ms, the same cutoff as the library's session delete). The rooms step is
  independent of the data steps: a missing or failing `ROOMS` binding never blocks erasure, but the job is only
  `done` once rooms confirmed, and until then it stays open and the cron logs (counts only) every hour.
  Activation order: docs/LIBRARY-DEPLOY.md "2a". `library/lifecycle-rooms.test.ts` asserts the wiring and that the
  binding is NOT active in `library/wrangler.jsonc` before the second deploy.
- **N1 (closed)**: `creates` and `owners` carry `session_created_at` (the creating session's `createdAt`, additive
  columns; legacy rows fall back to their registration time). The `revoke` sweep selects
  `session_created_at <= revoked_before`, the `lifecycleDenied` rule, so a room a stolen (old) session created after
  `revokedBefore` but before the job existed is swept, and a genuinely newer session's room survives. `addOwner`
  answers `true` (the Worker sweeps again and answers 404) for an erased account OR a revoke that voids the creating
  session, which closes the create that passed the identity gate just before the job existed.
- Deploy order: rooms is deployed AFTER library (SESSION binding), so the library's `ROOMS` binding cannot exist
  on the first library deploy. Add `"services": [{"binding":"ROOMS","service":"meowquiz-rooms"}]` (no `entrypoint`: `Rooms` is the default
  export of `rooms/entry.ts`, and `entrypoint` names a NAMED export, like the rooms Worker's own `SESSION` binding)
  to `library/wrangler.jsonc` and redeploy the library once rooms exists (a commented block there; the first deploy cannot bind a
  Worker that does not exist). Until then delivery throws and the library job stays open (retry).

## O2 grace (`AUTH_OUTAGE_GRACE_MS` = 5 min)

- Measured from a device's last REAL verification (`checked_at`). `SESSION.check` answers `live` with
  `unverified: true` when the library served the row from its own grace (Auth unreachable at refresh time, up to
  15 min past the access-token expiry); the room treats that exactly like a failed check: it continues inside the
  5 min, never renews `checked_at`, and pauses after it. So the total grace is 5 min from the last verification,
  not 5 + 15. It recovers by itself when a verified `live` returns.
- Worst case, stated honestly: while the access token is valid the library answers `live` WITHOUT contacting
  Auth, and that counts as a verification. So the bound is up to the access-token lifetime (~15 min) plus the
  5 min grace, about 20 min from the last Auth contact; the 5 min bound applies from the last time the library
  itself had a fresh answer.
- Inside it, privileged commands and private frames continue (the core still re-validates the device).
  After it: a command is nacked `INTERNAL` (retryable, socket stays; the next command re-checks and recovers),
  a privileged socket is closed `1013` (retryable, never `4401`).
- A known revoked/ended/gone verdict denies at once. Room creation, operator join, ownership recovery and a
  sign-in rebind need a VERIFIED `resolve`: a session served from the library grace makes `resolve` fail (503),
  as does Auth being down. A restore-in-progress `check` answers `ended` (fail closed).
- No Auth call per game action: `check` is one D1 read in the library; Auth is contacted only by its lease-guarded refresh.
