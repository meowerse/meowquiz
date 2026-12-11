# Rooms lifecycle: account removal (O3) and bounded Auth-outage grace (O2)

Owner decisions: roadmap Addendum 7. Code: `rooms/lifecycle.ts` (policy + durable job table),
`rooms/lifecycle-worker.ts` (sweep, RPC, R11 guard), `rooms/room-do.ts` (`/erase`, grace),
`library/lifecycle-rooms.ts` (delivery from the library).

## O3 account deletion / revocation

- Rooms Worker RPC (service binding `ROOMS`, entrypoint `accountRemoved({sub, kind, revokedBefore?})`,
  `kind` = `erase` | `revoke`). It records a durable job in the Registry (`lifecycle` table, one row per
  account) BEFORE touching any room, then sweeps: per room `POST /erase` -> close every socket, refuse every
  command, unpin library media (a failure keeps the data and retries), delete Registry routes and all Room
  Durable Object state (private quiz, notes, devices, codes). Returns `{rooms, closed, failed}`.
- Idempotent (a replay erases nothing twice; `erase` is sticky, `revoked_before` only grows). A failed room
  keeps the job open with exponential backoff (30 s .. 1 h); the rooms cron (`*/5`) retries open jobs.
- `sub -> rooms`: the Registry `owners` table plus pending `creates` claims. A create racing the sweep: `addOwner`
  answers `true` for an account with an open job and the Worker sweeps again and answers 404.
- R11 at the identity seam (`guarded`): an erased account, or a session created at or before `revoked_before`, is
  no principal on any rooms route (create, join, recovery, WebSocket upgrade). `erase` rows are permanent,
  `revoke` rows are pruned after 90 days.
- Library delivery: `removeAccountRooms(env, store, input)` calls `ROOMS.accountRemoved` then
  `store.deletePins(sub)`; it throws unless both succeeded (the caller's durable job retries).
- Backstops that stay: `SESSION.check` answering `gone` ends an active room within 60 s; the 24 h expiry.
- NOT in this repo yet: the F2 receiver that calls `removeAccountRooms` on a purge or revocation event (the
  library has `erased_subjects`/`lifecycle_jobs` tables but no handler). Wire it there.
- Deploy order: rooms is deployed AFTER library (SESSION binding), so the library's `ROOMS` binding cannot exist
  on the first library deploy. Add `"services": [{"binding":"ROOMS","service":"meowquiz-rooms","entrypoint":"Rooms"}]`
  to `library/wrangler.jsonc` and redeploy the library once rooms exists. Until then delivery throws (retry).

## O2 grace (`AUTH_OUTAGE_GRACE_MS` = 5 min)

- Measured from a device's last SUCCESSFUL `check` (`checked_at`); a failed check never renews it; a
  `checked_at` more than 60 s in the future earns no grace.
- Inside it, privileged commands and private frames continue (the core still re-validates the device).
  After it: a command is nacked `INTERNAL` (retryable, socket stays; the next command re-checks and recovers),
  a privileged socket is closed `1013` (retryable, never `4401`).
- A known revoked/ended/gone verdict denies at once. Room creation, operator join and recovery need a
  successful `resolve` (503 otherwise); a restore-in-progress `check` answers `ended` (fail closed).
- No Auth call per game action: `check` is one D1 read in the library; Auth is contacted only by its lease-guarded refresh.
