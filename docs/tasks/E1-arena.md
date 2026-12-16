# E1 — Arena foundation

Base 359d248. New pure modules only. The Arena owner has core arena, grading,
results, nickname and export-cells modules, their tests and ARENA-PROTOCOL.md.
The integration owner reviews the new contract and owns all existing contracts.

Read the 2026-12-11 question types and game modes design sections C, E, F and G,
src/contracts/quiz.ts, src/core/quiz.ts, src/core/text.ts and docs/PONYTAIL.md.
Implement single choice and true/false, anonymous generated and editable handles,
authoritative deadlines, replay protection, reconnect projections, safe exports
and host summaries. Never expose answers early. No routes or live flags.

Verify with focused bun tests for those modules and check types. Record progress
and pending integration here.

## E1 builder checkpoint

Implemented the isolated contract, ArenaRound and pure helpers, five test files and ARENA-PROTOCOL.md on feat/public-library-ui from 359d2482450e6a187972f1342f4c8b9b12804823. No shared code or live flags changed.

- Focused Bun tests passed, including 1,000 shuffle games, the whole-game projection walk, grace, replay, lock and kick, Assessment, host summary, nickname filters and CSV round trip.
- Temporary defects were reverted. Storing the display index produced "Received: false" in grading.test.ts. Removing formula protection produced 'Received: "=title"' in the CSV walk.
- Scoped vp check and strict TypeScript passed. Shared tsc initially saw concurrent public-library translation work and passed on retry.
- The room must provide authenticated IDs, clock, measured RTT, serialized operations and private random seed. The protocol records eligibility, timer, visibility and retention choices.
- Pending with parent and E2 are independent review, integrated gate, durable replay, room transactions, coalesced sockets, token lifecycle and real WebSocket leak tests. Product UI, local history, capacity measurements and launch stay deferred.
