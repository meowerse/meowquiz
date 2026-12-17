import { describe, expect, test } from "bun:test";
import { ArenaRound, arenaDefaults } from "./arena";
import { playerFrameSchema, resultsSchema } from "../contracts/arena";
import type { Quiz } from "../contracts/quiz";
import { summarize } from "./results";

const multiQuiz: Quiz = {
  schema: 3,
  id: "m",
  title: "Multi arena",
  version: "1",
  themes: [
    {
      name: "T",
      questions: [
        {
          type: "multi",
          text: "Pick A and C",
          options: ["A", "B", "C", "D"],
          correctIndexes: [0, 2],
          notes: "SECRET_NOTE",
          extra: { hidden: "SECRET_EXTRA" },
        },
      ],
    },
  ],
};

async function create(overrides = {}) {
  return ArenaRound.create(
    structuredClone(multiQuiz),
    "revision-multi",
    {
      ...arenaDefaults("competition"),
      timerDuration: 10,
      readMs: 100,
      showCorrect: true,
      ...overrides,
    },
    new Uint8Array(32),
  );
}

describe("Arena multiple-correct rounds", () => {
  test("player frames accept unique answer sets and reject malformed ones", () => {
    const ok = { t: "answer", id: "a", q: "q000", r: [0, 2] };
    expect(playerFrameSchema.safeParse(ok).success).toBe(true);
    expect(playerFrameSchema.safeParse({ ...ok, r: [2, 0] }).success).toBe(true);
    for (const r of [[], [0, 0], [0, 6], [-1], [0, 0.5], "0", [0, 1, 2, 3, 4, 5, 6]]) {
      expect(playerFrameSchema.safeParse({ ...ok, r }).success, JSON.stringify(r)).toBe(false);
    }
  });

  test("exact-set answers are mapped from display order, graded once and kept secret until reveal", async () => {
    const game = await create();
    await game.join("p1", 0);
    await game.join("p2", 0);
    await game.join("p3", 0);
    expect(game.command({ t: "arena_start", id: "s" }, 0)).toBe(true);
    const read = game.reconnect("p1", 1);
    expect(read?.question).toMatchObject({ type: "multi" });
    expect(read?.question?.options).toBeUndefined();
    expect(JSON.stringify(read)).not.toMatch(/correct|SECRET|distribution/);

    const options = game.reconnect("p1", 100)?.question?.options ?? [];
    expect(options).toHaveLength(4);
    const displayA = options.indexOf("A");
    const displayB = options.indexOf("B");
    const displayC = options.indexOf("C");
    const displayD = options.indexOf("D");
    expect(new Set([displayA, displayB, displayC, displayD]).size).toBe(4);

    // wrong shapes are rejected before any pending entry exists
    expect(game.answer("p1", "q000", displayA, 100)).toEqual({ reason: "invalid" });
    expect(game.answer("p1", "q000", [], 100)).toEqual({ reason: "invalid" });
    expect(game.answer("p1", "q000", [displayA, displayA], 100)).toEqual({ reason: "invalid" });
    expect(game.answer("p1", "q000", [displayA, 4], 100)).toEqual({ reason: "invalid" });
    expect(game.answer("p1", "q000", [displayA, 0.5], 100)).toEqual({ reason: "invalid" });

    // p1 picks exactly A and C; p2 picks only A; p3 picks A, C and D
    expect(game.answer("p1", "q000", [displayC, displayA], 200)).toEqual({ stored: true });
    expect(game.answer("p2", "q000", [displayA], 250)).toEqual({ stored: true });
    expect(game.answer("p3", "q000", [displayD, displayA, displayC], 300)).toEqual({
      stored: true,
    });
    // first valid answer wins; replays return stored:true
    expect(game.answer("p1", "q000", [displayB], 301)).toEqual({ stored: true });
    const me = game.reconnect("p1", 302)?.me;
    expect(me?.answer).toEqual([displayA, displayC].toSorted((a, b) => a - b));
    expect(JSON.stringify(game.projector(302))).not.toMatch(/correct|distribution/);

    expect(game.command({ t: "arena_reveal", id: "r" }, 400)).toBe(true);
    const reveal = game.reconnect("p1", 401);
    expect(reveal?.question?.type).toBe("multi");
    expect(reveal?.question?.correctIndexes).toEqual(
      [displayA, displayC].toSorted((a, b) => a - b),
    );
    expect(reveal?.question?.correctIndex).toBeUndefined();
    expect(reveal?.question?.distribution).toEqual(
      options.map((_, i) => (i === displayA ? 3 : i === displayC ? 2 : i === displayD ? 1 : 0)),
    );
    expect(reveal?.me).toMatchObject({ correct: true, points: 995 });

    expect(game.command({ t: "arena_end", id: "e" }, 500)).toBe(true);
    const snapshot = game.snapshot("a".repeat(32), 600);
    expect(snapshot.quiz.questions[0]).toMatchObject({
      type: "multi",
      options: ["A", "B", "C", "D"],
      correctIndexes: [0, 2],
    });
    expect(snapshot.answers.q000?.p1).toEqual([[0, 2], 100, 995, true]);
    expect(snapshot.answers.q000?.p2?.[3]).toBe(false);
    expect(snapshot.answers.q000?.p3?.[3]).toBe(false);
    expect(JSON.stringify(snapshot)).not.toMatch(/SECRET/);
    expect(resultsSchema.safeParse(snapshot).success).toBe(true);
    // tampering a multi verdict fails strict snapshot validation
    const forged = structuredClone(snapshot);
    if (forged.answers.q000?.p2) forged.answers.q000.p2[3] = true;
    expect(resultsSchema.safeParse(forged).success).toBe(false);
    const duplicateExpected = structuredClone(snapshot);
    const expectedQuestion = duplicateExpected.quiz.questions[0];
    if (expectedQuestion?.type === "multi") expectedQuestion.correctIndexes = [0, 0];
    expect(resultsSchema.safeParse(duplicateExpected).success).toBe(false);

    const summary = summarize(snapshot);
    expect(summary.questions[0]).toMatchObject({
      type: "multi",
      present: 3,
      distribution: [3, 0, 2, 1],
      correctRate: 1 / 3,
    });
    expect(summary.participants.find((p) => p.pid === "p1")).toMatchObject({
      correct: 1,
      accuracy: 1,
      points: 995,
    });
  });

  test("assessment and flat-speed scoring both require the exact set", async () => {
    const game = await create({
      ...arenaDefaults("assessment"),
      readMs: 0,
      timerDuration: 10,
      showCorrect: true,
    });
    await game.join("p1", 0);
    game.command({ t: "arena_start", id: "s" }, 0);
    const options = game.reconnect("p1", 0)?.question?.options ?? [];
    const display = (text: string) => options.indexOf(text);
    expect(game.answer("p1", "q000", [display("A"), display("C")], 500)).toEqual({ stored: true });
    game.command({ t: "arena_reveal", id: "r" }, 600);
    expect(game.reconnect("p1", 601)?.me).toMatchObject({ correct: true, points: 1000 });
    game.command({ t: "arena_end", id: "e" }, 700);
    expect(game.snapshot("b".repeat(32), 800).answers.q000?.p1?.[2]).toBe(1000);
  });

  test("checkpoint and compact pending rows restore a multi answer after eviction", async () => {
    const settings = {
      ...arenaDefaults("competition"),
      timerDuration: 10,
      readMs: 0,
      showCorrect: true,
    };
    const seed = new Uint8Array(32);
    const original = await ArenaRound.create(
      structuredClone(multiQuiz),
      "revision-multi",
      settings,
      seed,
    );
    await original.join("p1", 0);
    expect(original.command({ t: "arena_start", id: "s" }, 0)).toBe(true);
    const options = original.reconnect("p1", 0)?.question?.options ?? [];
    const display = (text: string) => options.indexOf(text);
    expect(original.answer("p1", "q000", [display("C"), display("A")], 100)).toEqual({
      stored: true,
    });
    const checkpoint = original.checkpoint();
    const pending = original.submissions();
    expect(pending).toHaveLength(1);
    expect(Array.isArray(pending[0]?.[1][0])).toBe(true);
    const restored = await ArenaRound.create(
      structuredClone(multiQuiz),
      "revision-multi",
      settings,
      seed,
    );
    restored.restore(checkpoint, pending);
    expect(restored.command({ t: "arena_reveal", id: "r" }, 200)).toBe(true);
    expect(restored.reconnect("p1", 201)?.me).toMatchObject({ correct: true });
  });
});
