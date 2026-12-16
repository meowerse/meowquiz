# Arena capacity and release checks

The provisional ceilings are 50 players per room and 40 games per day across the installation. Keep production creation disabled until the hosted checks below pass. This release uses text-only questions. No R2 bucket or billing change is required for Arena.

## Local evidence

Run `bun tools/arena-capacity.ts` to exercise the pure engine with 10 and 50 players. The test submits answers from 500 ms before the deadline through the inclusive 500 ms grace period, restores the first question from serialized state and submissions, then resubmits changed answers to verify first-answer preservation. It checks three accepted renames, refusal of the fourth, rejection of player 51, and result parsing and counts.

| Players | Questions | Answers retained | Snapshot bytes | Snapshot build, local wall time |
| ------- | --------- | ---------------- | -------------- | ------------------------------- |
| 10      | 100       | 1,000            | 38,466         | 10.09 ms                        |
| 50      | 100       | 5,000            | 137,569        | 16.49 ms                        |

At simulated RTTs of 20, 150 and 400 ms the same response earned 900 points in all three cases. These are synthetic choice questions with six options. The local measurements cannot establish hosted CPU or billing.

Run `bun run e2e:connected arena.spec.ts` for local Chromium and workerd. The classroom journey opens 50 player sockets from one browser, checks the 51st join returns full, then confirms 50 individual receipts and the host count. The separate host, phone and projector journey drops an answer before delivery, checks the unchanged replay, reloads after acceptance, checks answer visibility and saves the result after cancelling Back.

## Outstanding hosted acceptance

Use an isolated synthetic session with no real participant data. Keep only aggregate measurements. Do not increase the caps on the shared deployment for load testing.

- Measure heartbeat billing, requests per join, SQL rows per join, command and flush, broadcast CPU and 30-minute duration with and without hibernation. Include the Registry and the share of shared daily quotas.
- Measure the join storm, reconnect storm, late bursts across eviction, latency compensation and rename coalescing. Confirm at most three outgoing frames per reconnect and two rename broadcasts per second. Use an isolated test configuration for sizes above the public limit.
- Verify snapshot size under 1.5 MB and build CPU at most 50 ms. Finish with the host disconnected, recover on another signed-in device, verify claim and deletion at ten minutes. Confirm unclaimed expiry and immediate account erasure.
- Publish the privacy policy and inventory before enabling creation. Confirm authentication with the production BFF and keep public image publishing and cloud media disabled while text-only mode is active; public text listings run from D1 without R2.
