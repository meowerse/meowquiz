# Arena capacity and release checks

The provisional ceilings are 50 players per room and 40 games per day across the installation. Capacity measurements below use the default Competition preset; Assessment uses the same grading path and snapshot shape with a flat 1000-point correct answer and the preset stored in `settings.preset`. Production activation is committed with `ARENA_ENABLED=1` (server auth/allowlist gates remain); hosted load/billing measurements below are still outstanding and should be verified post-activation. This release uses text-only questions. No R2 bucket or billing change is required for Arena.

## Local evidence

Run `bun tools/arena-capacity.ts` to exercise the pure engine with 10, 25 and 50 players. Each run submits answers from 500 ms before the deadline through the inclusive 500 ms grace period, restores the first question from serialized state and submissions, then resubmits changed answers to verify first-answer preservation. It checks three accepted renames, refusal of the fourth, rejection of player 51, and result parsing and counts. "Burst answer frames" is the serialized JSON request bytes for one question's concurrent answers; pending JSON is the serialized submission map for that burst.

| Players | Questions | Answers retained | Answers per burst | Burst answer frame bytes | Pending JSON bytes | Snapshot bytes | Snapshot build, local wall time* |
| ------- | --------- | ---------------- | ----------------- | ------------------------ | ------------------ | -------------- | -------------------------------- |
| 10      | 100       | 1,000            | 10                | 450                      | 166                | 38,466         | 95.30 ms                         |
| 25      | 100       | 2,500            | 25                | 1,150                    | 429                | 75,671         | 128.28 ms                        |
| 50      | 100       | 5,000            | 50                | 2,300                    | 866                | 137,569        | 271.09 ms                        |

_Local wall times and generated-seed snapshot sizes vary slightly by run and machine; synthetic frame/pending byte counts are deterministic. These are synthetic choice questions with six options. The local measurements cannot establish hosted CPU or billing._

At simulated RTTs of 20, 150 and 400 ms the same response earned 900 points in all three cases. Pongs later than 5 s and pongs with a wrong or missing nonce are ignored, and RTT credit is capped at 50 ms measured (25 ms elapsed-time credit).

Run `bun test rooms/arena-storage.test.ts` for local Durable-Object SQLite evidence over 10, 25 and 50 players × 100 questions (up to 5,000 accepted answers). It drives accepted-answer writes through the Arena Room and compares statement/bind bytes with the old full pending-JSON update. `Accepted SQL bytes` measures statement+bind bytes with the same estimator for both paths; the old path's one `UPDATE q_answers SET pending=?,flush=?` per answer is the baseline. New per-answer writes are 104–143 bytes (two statements only on a question's first answer: one row insert plus the flush update; one insert thereafter).

| Players | Answers | Accepted statements | Baseline statements | Accepted SQL bytes | Baseline pending-JSON SQL bytes | Legacy pending JSON, first → last answer | Snapshot bytes* | DB serialize bytes after first burst → after finish |
| ------- | ------- | ------------------- | ------------------- | ------------------ | ------------------------------- | ---------------------------------------- | --------------- | --------------------------------------------------- |
| 10      | 1,000   | 1,100               | 1,000               | 111,404            | 297,281                         | 48 → 471                                 | 67,114          | 73,728 → 188,416                                    |
| 25      | 2,500   | 2,600               | 2,500               | 274,859            | 1,623,836                       | 48 → 1,176                               | 149,436         | 98,304 → 372,736                                    |
| 50      | 5,000   | 5,100               | 5,000               | 547,284            | 6,183,261                       | 48 → 2,351                               | 286,878         | 155,648 → 700,416                                   |

\*Snapshot bytes vary by a few dozen bytes with the generated shuffle seed and resulting correctness/points digits; storage-row counts and statement counts are deterministic.

`q_pending` holds one row per current-question participant (10/25/50 after a burst) and is empty after finish; accepted rows are keyed by `(q, pid)` so duplicate inserts cannot score twice. The 50-player, 5,000-answer run uses about 11× fewer SQL bytes than re-serializing growing pending JSON, with per-answer write bytes staying bounded instead of growing from 48 to 2,351 bytes. This is local in-memory `bun:sqlite` evidence, not a measurement of workerd storage billing.

For browser frame and heartbeat evidence, `bun test rooms/room-do.test.ts rooms/client.test.ts rooms/arena-storage.test.ts` covers raw `hb` auto-response configuration without waking, nonce rejection and RTT cap preservation, reconnect/replay restore, first-answer-wins after reveal, rollback on failed writes, and compact storage writes. The 50-player ceiling is checked by `bun tools/arena-capacity.ts` and the connected classroom journey below.

Run `bun run e2e:connected arena.spec.ts` for local Chromium and workerd. The classroom journey opens 50 player sockets from one browser, checks the 51st join returns full, then confirms 50 individual receipts and the host count. The separate host, phone and projector journey drops an answer before delivery, checks the unchanged replay, reloads after acceptance, checks answer visibility and saves the result after cancelling Back.

## Outstanding hosted acceptance

Use an isolated synthetic session with no real participant data. Keep only aggregate measurements. Do not increase the caps on the shared deployment for load testing.

- Measure heartbeat billing, requests per join, SQL rows per join, command and flush, broadcast CPU and 30-minute duration with and without hibernation. Include the Registry and the share of shared daily quotas.
- Measure the join storm, reconnect storm, late bursts across eviction, latency compensation and rename coalescing. Confirm at most three outgoing frames per reconnect and two rename broadcasts per second. Use an isolated test configuration for sizes above the public limit.
- Verify snapshot size under 1.5 MB and build CPU at most 50 ms. Finish with the host disconnected, recover on another signed-in device, verify claim and deletion at ten minutes. Confirm unclaimed expiry and immediate account erasure.
- Privacy policy/inventory are published (Meowerse privacy/terms); confirm authentication and acceptance with the production BFF after activation. Keep public image publishing and cloud media disabled while text-only mode is active; public text listings run from D1 without R2. Hosted capacity/billing measurements remain a post-activation follow-up. Rooms Workers Logs keep fixed-name metrics/errors only (`logs.invocation_logs=false`, `redact_query_string=true`, no destinations); verify these on the live dashboard per docs/LIBRARY-DEPLOY.md (Observability and privacy).
