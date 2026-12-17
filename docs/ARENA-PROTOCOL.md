# Arena v1 foundation

E1 supplies the pure rules and wire types. Board and Arena consume the same parsed quiz document. Choice questions with 2–6 options and multiple-correct (`type: "multi"`, schema 3) questions are playable; true/false is a two-option choice. Text, images and unknown/unsupported question types fail creation. The summary reader can exclude a future poll, but the v1 snapshot parser accepts choice and multiple-correct only.

## Authority and boundaries

- Create one `ArenaRound` from a validated quiz, revision hash, room settings and a private random seed of at least 128 bits. The engine copies authored options and drops notes and extensions. Use the host language at creation.
- The E2 room must authenticate principals, serialize operations, pass server receipt times in integer milliseconds and pass only server-measured RTT. Validate participant frames with `playerFrameSchema` before dispatch. Player sockets cannot send host commands. Scope command IDs to a room and rename IDs to a player. Persist replay state and restore pending submissions across eviction in E2.
- A player code grants only a player token. E2 supplies a distinct opaque player ID and stores a token hash. Never use the token as the ID. Resume the latest authenticated socket, close its predecessor, and revoke on kick or end. A repeated join with the same ID resumes the same active player even when joining is locked. The cap counts 50 distinct admissions including kicked players.
- Use generated names in the room language. Only validated names leave the authority. Reserve other players' generated names so a host reset is always possible. A host reset locks that player. Reset all restores names without changing individual locks. A successful player rename consumes one of three changes. Reserved and blocked skeletons take precedence over mixed-script errors for impersonation cases. Render all participant strings as plain text.
- Use the existing socket budgets, join throttling and account limits in E2. Coalesce counts and names at most twice per second. Only privileged devices receive `hostProgress` IDs and `hostRoster`. Never broadcast the engine, a host record or a snapshot as an audience frame.

## Round and answers

`arena_start` requires a player. Questions run in authored order with zero-based fixed keys q000 through q099. Each goes through read, open and reveal. A zero read delay opens immediately. Next shows the leaderboard when enabled, then advances or completes. Skip discards the current submissions. A host end or expiry grades an open question once and excludes a question still being read.

A player joining after opening becomes eligible on the next question. The snapshot stores inclusive firstQ and exclusive leftQ for a kick. Kicked participants retain earlier results and rank in host statistics but disappear from public lists. Ties use competition ranks. Rankings include adjustments, accuracy excludes them.

Schedule `tick` at startsAt and deadline + 501 ms. The submission interval includes startsAt and the full 500 ms grace. Explicit reveal closes immediately. Only the first valid answer per player and key counts. Replays of that answer in the current question return the same `{stored:true}` even after reveal. Stale keys never score. No correctness check runs on receipt. The server caps client-influenced RTT at 50 ms measured (at most 25 ms time credit) and ignores pongs delayed more than 5 s.

### Scoring presets

One authoritative server-side grading path handles both presets at reveal:

- `competition` is the default. Correct answers earn the existing speed-adjusted 1000–500 points when `speed` is enabled, or a flat 1000 when the host disables the speed bonus.
- `assessment` awards a flat 1000 points for each correct answer. Compensated response time is still recorded and summarized as informational data, but it is not scored. `settings.speed` must be false for assessment.

`settingsSchema` validates the preset enum and the assessment/speed invariant. A room or results snapshot created before presets existed has no `preset` field; parsing defaults it to `competition`. The preset is fixed at room creation and cannot be changed by any host command after room creation. The server checkpoint, results snapshot (`settings.preset`), host summary and public `ArenaView.preset` all carry the value; the viewer/projector and phones show it during play and at results, and CSV/TSV plus JSON exports include it. The additive `ArenaView.preset` field stays under `ARENA_PROTOCOL = "meowquiz.room.v2"`; older peers that omit it are read as `competition` and older settings objects without `preset` remain valid.

Accepted answers are durable compact rows keyed by question and participant (`q_pending(q,pid,seq,stored,elapsed)`), so an accepted answer is one idempotent insert instead of rewriting the pending collection JSON. Replay, reconnect restore after hibernation, first-answer-wins and later reveal/scoring read the same rows in acceptance order. A later question drops rows for the previous key in the same transaction that commits its opening; finishing deletes every live answer row before results are available. Rooms created before compact rows migrate their pending JSON once on load.

### Heartbeat, wake and RTT

Transport liveness and gameplay RTT are separate frames:

- The browser sends the raw text frame `hb` every 20 s. The Room Durable Object configures `setWebSocketAutoResponse(new WebSocketRequestResponsePair("hb", "hb"))`, so the Workers runtime answers it without waking the object. Raw `hb` is not JSON, has no nonce, grants no RTT credit and cannot trigger an answer, reveal or reconnect replay.
- Server-measured gameplay RTT uses JSON `{t:"ping",nonce}` after the socket receives authoritative state, answered by `{t:"pong",nonce}`. The nonce is generated per socket and stored in the socket attachment. Only a matching nonce measured within 5 s sets RTT, capped at 50 ms (25 ms time credit). A wrong nonce, replayed stale pong, delayed pong or raw `hb` never sets RTT.

Both frame shapes remain under `ARENA_PROTOCOL = "meowquiz.room.v2"`; custom subprotocol framing and reconnect/replay state are unchanged.

Shared order uses Fisher–Yates with HMAC-SHA256 over the question key. Individual order appends the player ID to the key before signing. Each descending step i uses big-endian digest word i−1 modulo i+1. The individual projector uses author order without letters. Map display indexes to stored indexes immediately and invert only for projections. Seed and mapping stay private.

`projector` and `reconnect` reveal only the current prompt during read, then options at open. The reconnect view includes the player's own submitted display index. Correctness and counts by option appear only at reveal when enabled. Assessment defaults hide interim results and public rankings. Final phones receive personal score, rank and accuracy. Per-question detail requires showResults. Use the first three final leaders for the podium. Hidden names leave ranks and points only.

### Multiple-correct questions

A parsed `type: "multi"` question (schema 3, `correctIndexes: number[]`) keeps the authored option order inside the private round. Player answers use the same `answer` frame with `r` as an array of 1–6 unique display indexes; the server maps them through the private per-player order to stored indexes, sorts the set and accepts only the first valid answer. `ArenaView.question.type` is `"choice" | "multi"`; options are hidden during read, and `correctIndexes` (display indexes) plus the per-option `distribution` appear only after reveal when `showCorrect` is enabled. A player's own submitted/display set is echoed in `me.answer` as an array. Grading is exact set: a subset, superset, duplicate or malformed selection scores zero; a correct set earns the same competition or assessment points as a single choice. Snapshot answer tuples carry the stored index array in the first slot for multi questions and keep the scalar index for choice; snapshot question excerpts use `{type:"multi", correctIndexes}`. Results summaries distribute each selected option, details and CSV/TSV/JSON exports print the whole selected/correct set. Older snapshots and choice frames stay valid; older parsers reject multi snapshots or frames safely rather than grading them wrongly. The additive fields stay under `ARENA_PROTOCOL = "meowquiz.room.v2"`; connected and Arena clients should be deployed with the Worker when they need to present multi questions.

## Results and export

On completion, host end, idle or hard expiry, or owner close, call `snapshot` with a fresh 128-bit lowercase hex ID and creation time. The first successful build is retained. The quiz excerpt includes only reached questions. Answer tuples contain the stored index (or stored index array for a multi question), compensated elapsed milliseconds, points and correctness. The host summary returns ratios or null, response seconds rounded to tenths, and null for unavailable statistics. The snapshot keeps `settings.preset`; legacy snapshots without it parse as `competition`.

E2 must atomically persist the snapshot and delete live data and player credentials before final disconnect. Deliver only to owner and operator via results_ready and results_chunk (frames at most 64 KiB). Verify SHA-256 and durably save or explicitly export before results_ack. Match both ID and digest. Repeat matching acknowledgements retain the first claim time. Return RESULTS_MISMATCH on mismatch and results_gone after deletion. Delete 10 minutes after claim or explicit close, otherwise 24 hours after end bounded by 48 hours after room creation. Owner discard and account erasure delete immediately.

Local imports go through `parseSnapshot` with a 2 MB limit. Use `csv` or `tsv` with raw cells including headers. Only finite numeric values bypass formula protection. Pass semicolon for Russian decimal comma and comma for English decimal point. No network, persistence, routes or UI are part of E1.

XLSX export is intentionally not shipped: CSV/TSV and JSON cover spreadsheet and archival use without adding an OOXML/ZIP writer to the first-load bundle budget (see `PERFORMANCE.md`). Revisit only if workbook formatting becomes a requirement, and load any XLSX generator lazily.

## Connected implementation

The browser uses `/arena?host=1` for setup, `/arena?code=…` for players and `/arena?viewer=…` for projectors. Only invitations belong in URLs. The device credential travels in the WebSocket subprotocol. The client waits for the authoritative state on reconnect before retrying an unconfirmed answer to the same open question.

Use `GET /api/rooms/mine?mode=arena` and `POST /api/rooms/{id}/operators/self?mode=arena` to recover an Arena on the same account. Ordinary Board listings exclude Arena rooms. The Room rejects Board recovery against an Arena before any device revocation. Account erasure still covers both modes.

The rooms Worker accepts new games only when `ARENA_ENABLED=1`. The connected UI additionally requires `VITE_MQ_ARENA=1`. See [capacity and launch checks](ARENA-CAPACITY.md).

### Browser admission during storage failures

Stale seats that cannot be revalidated are cleared locally: on expiry for host and player seats, and on terminal socket closes (revoked 4001, ended 4002, replaced 4003 for host/viewer, unsupported 1003 after room deletion), so a deleted room's Resume entry does not remain. Player 4003 does not clear the shared seat, because a replacement tab uses that same seat.

Player tabs serialize first admission by room code using Web Locks. Inside the lock, reuse a valid seat or reserve local storage (including a random 22-character admission key) before requesting one. The join request carries that key; the Room durably records key hash -> participant and derives the token from the private room seed, so a retry with the same key returns the same seat and a new seat needs a new key. Without a lock or writable storage, show a localized storage warning and make no admission request. A definitive 4xx business refusal releases the reservation; a transport failure or 5xx keeps it as retryable with the same key. If the server admitted the player but the browser cannot persist the credential, retain the non-retryable reservation until the room's 24-hour maximum lifetime expires to prevent duplicate admissions. A room code alone cannot recover a lost player credential.
