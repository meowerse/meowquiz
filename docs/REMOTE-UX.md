# Connected host UX: `/remote`, the Devices sheet and going online

Connected builds only (`VITE_MQ_CONNECTED=1`). The offline build (`bun run build`) emits no `remote.html`,
no `/remote` route and no Devices sheet (`tools/check-no-synthetic.ts --target offline` proves it). The ONE
production build (`bun run build:production`) ships `/remote` and the library UI; its guard
(`--target production`) only forbids the synthetic identity.

## URLs

| URL       | What                                                                                      |
| --------- | ----------------------------------------------------------------------------------------- |
| `/`       | The app. Menu and in-game top bar have one **Devices** button (the old projector button). |
| `/remote` | The live control page for the room this device belongs to. Reload-safe, deep-linkable.    |
| `/viewer` | The audience display (local projector, or a connected display with a code).               |

`remote.html` is a byte copy of `index.html`: the same bundle boots, and `App.tsx` routes on
`location.pathname` with the History API (no hashes). The identity is the BFF session cookie
(`GET /api/auth/session`; no token ever reaches JavaScript), so any page of the app knows the account. Static assets use `html_handling: drop-trailing-slash`, so `/remote` serves
`remote.html`; `tools/gen-sw.ts` maps the navigation to the precached file.

## Control surface (`src/ui/screens/remote.tsx`)

One column, one primary action per stage in a bottom action bar. The bar is a
normal flex row below the scrollable stage (with safe-area bottom padding), so
it never overlays the private answer card or timer:

| Stage            | Main area                                                                                 | Primary action (bar)                                  |
| ---------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| not the operator | read-only game                                                                            | Take control                                          |
| board            | team strip (tap a team to pass the turn), tiles                                           | none: tap a tile                                      |
| question, choice | text, options, private answer card, timer                                                 | Reveal answer, or Lock in B once an option is armed   |
| question, multi  | text, option toggles, private answer card, timer                                          | Reveal answer                                         |
| question, text   | text, private answer card, timer                                                          | Reveal answer                                         |
| revealed         | picked option(s) marked, correct option(s) marked (icon tags with visually hidden labels) | Correct +N / Incorrect (icon + word, not colour only) |
| verdict          | result, countdown when auto-return is on                                                  | Continue (+ Stay here while the countdown runs)       |
| results          | standings                                                                                 | none                                                  |

Option selection mirrors the local operator. For single choice, `pick_option` records the team's
choice **and** reveals in one command (`GameSession.pickOption`), allowed only before the reveal,
once. A phone tap arms an option, the bar confirms it (a stray touch must not reveal the answer to
the room). For multiple correct, taps or digit keys 1-6 send `toggle_option` to change the team's
`pickedOptions` set without revealing; the reveal answer gate then publishes the set. Keys as on
the laptop: digits 1-6 arm or toggle an option, Enter/Space confirms or reveals, 1/2 judge after
the reveal, Escape closes the question.

The picked and the correct option or set are marked only after the reveal. Viewer-safe
projections carry `pickedOption`/`correctOption` for single choice and
`pickedOptions`/`correctOptions` for multiple correct, with the correct set added only after the
reveal; `rooms/leak.test.ts` and `rooms/multi.test.ts` walk both commands.

Secondary actions (Undo, Finish game, displays, operators, code, End session, Forget) live in
`RoomPanel`: the right rail on a desktop (>= 900 px), the **Room** sheet on a phone. It is mounted
in exactly one of the two. Destructive ones ask first.

## Going online from a running game

Devices sheet -> sign in -> **Continue online**: `POST /api/rooms` now takes an optional `seed`
(`seedSchema` in `rooms/protocol.ts`: scores, answered tiles, current team, open question,
reveal, pick). The room rebuilds the session through `GameSession.fromState`, which drops
anything invalid; timers and undo history are not carried. After that the room is the only
authority and the game continues on `/remote`.

Promotion is an explicit, idempotent transition (`src/sync/connected/promotion.ts`): after a confirm
(the timer stops, undo history is dropped, the room counts toward the 2-room limit) a
`promotion.json` record (`pending`, with the client create key and owner token) is written and the
local game becomes read-only. The local save is kept as a recovery checkpoint and is marked
`transferred` once the room exists, so there are never two live copies:

- `pending`: starting a new game is BLOCKED; retry or Cancel first. A definitive refusal (limit,
  preview, quiz with images, ...) clears the record and the save is editable again. A 401 keeps it
  pending: an earlier create may have succeeded.
- `transferred`: the menu shows "This game moved online" (open it, or continue locally from the
  save). Starting a new game is an explicit fork after a confirm: it clears the record.

## Same account, second operator

`POST /api/rooms/:id/operators/self` (access token, no fresh sign-in, no code, by owner decision):
the account that owns the room gets one more device with the LOWER `operator` role. Another account
is 403, a closed room is 404, the privileged-device cap applies (`ROOM_FULL`), and it is rate
limited to 20 per hour per account. The phone lists the account's games from `GET /api/rooms/mine`.

What the `operator` role can and cannot do (enforced in `rooms/room-core.ts`, not only hidden in the UI):

- can: take the seat (`takeover`, always, like the owner), select, reveal, pick, award, undo,
  timer, scores, turn, appearance;
- cannot (`FORBIDDEN`): revoke any device, mint viewer or invite codes, pair a display, label devices,
  end the room (`close`), `finish_early`, `restart`, release the seat; it sees no codes in its snapshot.
- the first (owner) device can always take the seat back.

Owner recovery (`POST /api/rooms/:id/devices`, needs a FRESH sign-in and the explicit confirmation,
5 per hour) mints a new `owner` device and revokes EVERY other owner and operator device, so exactly
one owner device is live afterwards. It ALSO revokes every co-host device joined by code and every unused invite code (in the same transaction, with the registry entries), because a thief holding the old owner device could otherwise keep a redeemed co-host seat or an invite code held for later. Legitimate co-hosts simply redeem a fresh code from the recovered owner. After a recovery `operators/self` answers 429 `RATE_LIMITED`
for 15 minutes (`LIMITS.selfOperatorCooldownMs`), so a thief cannot re-mint at once.

Auth for rooms is the library's BFF session. Every privileged device (owner, operator, co-host) is bound to
the session that minted it (`sref`) and to the room's privileged generation (`priv_gen`, bumped by recovery,
which also makes every older privileged device invalid by predicate). A WebSocket upgrade honours the cookie
only with an exact `Origin`; the Worker strips every client `x-room-*` header and sets `x-room-sub`,
`x-room-sref` and `x-room-auth-time` from `SESSION.resolve` alone. Each privileged command re-checks the
session (`SESSION.check`, uncached); private fan-out re-checks at most every 60 s. A device without a live
session of its own account is closed with `4401` ("Sign in again"); signing in again REBINDS the device (an
owner device needs an Auth login from the last 300 s, so the owner's sign-in goes through `fresh=1`; an
operator or co-host does not). `viewer` devices ignore the principal. If Auth is unreachable, bound devices
keep working (owner decision O2); new binds, creates and recovery need Auth. Revocation timings: see the
design table (`meowverse-design/2026-12-10-quiz-production-consolidation-design.md`, section 2.5).

Residual risk, stated plainly: someone who holds a LIVE Meowerse session of the owner (a stolen
unlocked browser profile) can still mint operator devices and run the game until the owner
signs out everywhere at Auth. They cannot kick the owner, end the room or add screens, and the
owner's recovery removes them, but the cooldown only delays a re-mint if that session is still alive:
revoke the session at Auth first, then recover.

A manual revoke of an operator does NOT start the cooldown (decision): whoever holds the owner device can already do everything an operator can and more, so a revoke-then-re-add loop gains nothing, while blocking a legitimate owner from re-adding a phone for 15 minutes in the middle of a game would hurt.

Rollout: the `devices.role` CHECK gained `operator`. A room created before that change keeps the old
constraint: `operators/self` answers 409 `ROOM_TOO_OLD` ("restart the room to add an operator", not
retryable, no sign-out), but the session-bound columns (`sref`, `gen`, `checked_at`) do not exist
there either, so a rebind or a privileged `check` on such a room fails with a 500, not
`ROOM_TOO_OLD`. No such room exists in production (the first production deploy creates the schema
fresh, and rooms live at most 24 hours), so this is documented rather than handled. If an old-schema
room ever has to be served, restart it.

## Not done / follow-ups

- The in-game sheet cannot list remote displays and operators of a room while the game is still
  local: that list (with disconnect, add display, add operator) is on `/remote` after "Continue online".
- A room created from a game cannot be taken back into the local game.

## Sign-out and device credentials (A2, Addendum 7)

- **One sign-out** (`finishSignOut`, `src/services/library-spaces.ts`) serves the library panel and the Online panel. Order: one durable write on the ROOT storage (`pendingLogout` plus the account space locked), then room sockets close, sync stops, and only then the `keepalive` logout request. Only a confirmed logout (2xx or 401) clears the marker.
- The next boot sends a queued logout before it reads the session, and a live cookie never unlocks anything while the marker is set. A session answer that arrives after a sign-out started is discarded. Sign-in (library bar, Online panel, `/remote`) first settles a queued logout and refuses to start while it cannot be confirmed, so the old logout cannot end the new session.
- **Device credentials** are one record per room, `meowquiz:room:<roomId>`, stamped with the creating account. Another account never sees them. `/remote` opens the newest or `?room=`, with a picker when two are stored. The old single `meowquiz:room` key is moved once on first read (never over a newer record; an unreadable one is left in place).
- A restored backup that contains a saved game drops a `transferred` promotion record (it would hide the restored save); a `pending` one is kept because it holds the create key.
