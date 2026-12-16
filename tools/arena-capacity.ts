/** Local rules benchmark only. Does not make network calls or estimate hosted CPU billing. */
import { strict as assert } from "node:assert";
import { ArenaRound, arenaDefaults } from "../src/core/arena";
import { elapsedTime, speedPoints } from "../src/core/grading";
import type { Quiz } from "../src/contracts/quiz";
import { PLAYER_CAP } from "../src/contracts/arena";
import { parseSnapshot } from "../src/core/results";

const quiz: Quiz = {
  schema: 2,
  id: "capacity",
  version: "1",
  title: "Capacity",
  themes: Array.from({ length: 10 }, (_, i) => ({
    name: "Theme " + i,
    questions: Array.from({ length: 10 }, (_question, j) => ({
      type: "choice",
      text: "Question " + j,
      options: ["One", "Two", "Three", "Four", "Five", "Six"],
      correctIndex: 1,
    })),
  })),
};
const settings = {
  ...arenaDefaults("competition"),
  timerDuration: 10,
  readMs: 0,
  showLeaderboard: false,
};
const create = () => ArenaRound.create(quiz, "revision", settings, new Uint8Array(32));
for (const players of [10, 25, PLAYER_CAP]) {
  let game = await create();
  const ids = Array.from({ length: players }, (_, i) => "p" + i);
  for (const pid of ids) {
    assert.ok("nick" in (await game.join(pid, 0)));
    for (let i = 1; i <= 3; i++)
      assert.equal(game.rename(pid, "n" + i, "Quiz" + pid + i, 0).t, "renamed");
    assert.ok("reason" in game.rename(pid, "last", "Spare" + pid, 0));
  }
  if (players === PLAYER_CAP) assert.deepEqual(await game.join("extra", 0), { reason: "full" });
  assert.equal(game.command({ t: "arena_start", id: "start" }, 1), true);
  let worst = 0;
  let pendingJsonBytes = 0;
  let answerFrameBytes = 0;
  for (let n = 0; n < 100; n++) {
    const start = n * 11000 + 1;
    const q = "q" + String(n).padStart(3, "0");
    const before = performance.now();
    for (const [i, pid] of ids.entries()) {
      const frame = JSON.stringify({ t: "answer", id: `${q}-${i}`, q, r: i % 6 });
      answerFrameBytes = Math.max(answerFrameBytes, new TextEncoder().encode(frame).byteLength);
      assert.ok(
        "stored" in
          game.answer(pid, q, i % 6, start + 9500 + Math.round((1000 * i) / (players - 1))),
      );
    }
    worst = Math.max(worst, performance.now() - before);
    pendingJsonBytes = new TextEncoder().encode(JSON.stringify(game.submissions())).byteLength;
    if (n === 0) {
      const data = JSON.parse(JSON.stringify([game.checkpoint(), game.submissions()]));
      game = (await create()).restore(data[0], data[1]);
      for (const [i, pid] of ids.entries()) {
        assert.ok("stored" in game.answer(pid, q, (i + 1) % 6, start + 10500));
        assert.equal(game.reconnect(pid, start + 10500)?.me?.answer, i % 6);
      }
    }
    assert.equal(game.hostProgress(start + 10500).answered, players);
    game.tick(start + 10501);
    assert.equal(game.command({ t: "arena_next", id: "next" + n }, start + 11000), true);
  }
  const before = performance.now();
  const json = JSON.stringify(game.snapshot("a".repeat(32), 1100001));
  const build = performance.now() - before;
  const bytes = new TextEncoder().encode(json).byteLength;
  assert.ok(bytes <= 1500000);
  const snapshot = parseSnapshot(json);
  assert.equal(
    Object.values(snapshot.answers).flatMap((row) => Object.keys(row)).length,
    100 * players,
  );
  console.log({
    players,
    questions: 100,
    answers: 100 * players,
    answersPerBurst: players,
    burstAnswerFrameBytes: players * answerFrameBytes,
    pendingJsonBytes,
    worstBurstWallMs: worst,
    snapshotWallMs: build,
    snapshotBytes: bytes,
  });
}
const scores = [20, 150, 400].map((rtt) =>
  speedPoints(1000, elapsedTime(2000 + rtt / 2, 0, rtt), 10000),
);
assert.equal(new Set(scores).size, 1);
console.log({ scores });
