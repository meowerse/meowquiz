import { expect, test } from "bun:test";
import { elapsedTime, speedPoints, grade } from "./grading";
import { ArenaRound, arenaDefaults } from "./arena";
import type { ArenaSettings } from "../contracts/arena";
import type { ChoiceQuestion } from "../contracts/quiz";
const question: ChoiceQuestion = {
  type: "choice",
  text: "Prompt",
  options: ["A", "B", "C", "D", "E", "F"],
  correctIndex: 4,
};
test("grading bounds and latency compensation", () => {
  for (const r of [null, "4", 5, -1, 6, 4.2]) expect(grade(question, r)).toBeFalse();
  expect(grade(question, 4)).toBeTrue();
  expect([-10, 0, 500, 1000, 1500].map((t) => speedPoints(1000, t, 1000))).toEqual([
    1000, 1000, 750, 500, 500,
  ]);
  for (const rtt of [20, 150, 400, 500]) expect(elapsedTime(1000 + rtt / 2, 0, rtt)).toBe(1000);
  expect(elapsedTime(1000, 0, 5000)).toBe(750);
});
const quiz = {
  schema: 2 as const,
  title: "Quiz",
  version: "1",
  id: "id",
  themes: [{ name: "Theme", questions: [question] }],
};
async function play(game: ArenaRound, elapsed: number, correct: boolean) {
  await game.join("p", 0);
  game.command({ t: "arena_start", id: "s" }, 0);
  const options = game.reconnect("p", 0)?.question?.options ?? [];
  const display = options.indexOf(correct ? "E" : "A");
  expect(display).toBeGreaterThanOrEqual(0);
  expect(game.answer("p", "q000", display, elapsed)).toEqual({ stored: true });
  game.command({ t: "arena_reveal", id: "r" }, elapsed + 1);
  game.command({ t: "arena_end", id: "e" }, elapsed + 2);
  return game.snapshot("a".repeat(32), elapsed + 3).answers.q000?.p;
}
async function score(
  preset: "competition" | "assessment",
  elapsed: number,
  correct: boolean,
  overrides: Partial<ArenaSettings> = {},
) {
  const game = await ArenaRound.create(
    quiz,
    "revision",
    { ...arenaDefaults(preset), timerDuration: 1, readMs: 0, showCorrect: true, ...overrides },
    new Uint8Array(32),
  );
  return play(game, elapsed, correct);
}
test("Competition scores speed while Assessment awards flat correctness points", async () => {
  expect(await score("competition", 0, true)).toEqual([4, 0, 1000, true]);
  expect(await score("competition", 500, true)).toEqual([4, 500, 750, true]);
  expect(await score("assessment", 0, true)).toEqual([4, 0, 1000, true]);
  expect(await score("assessment", 500, true)).toEqual([4, 500, 1000, true]);
  expect(await score("competition", 500, true, { speed: false })).toEqual([4, 500, 1000, true]);
  expect((await score("competition", 100, false))?.[2]).toBe(0);
  expect((await score("assessment", 100, false))?.[2]).toBe(0);
});

test("Legacy Competition checkpoint without preset and speed disabled scores flat 1000", async () => {
  const source = await ArenaRound.create(
    quiz,
    "revision",
    {
      ...arenaDefaults("competition"),
      speed: false,
      timerDuration: 1,
      readMs: 0,
      showCorrect: true,
    },
    new Uint8Array(32),
  );
  const legacyState = JSON.parse(JSON.stringify(source.checkpoint())) as Omit<
    ReturnType<ArenaRound["checkpoint"]>,
    "settings"
  > & { settings: Partial<ArenaSettings> };
  delete legacyState.settings.preset;
  const restored = (
    await ArenaRound.create(quiz, "revision", arenaDefaults("assessment"), new Uint8Array(32))
  ).restore(legacyState as unknown as ReturnType<ArenaRound["checkpoint"]>, []);
  expect(restored.checkpoint().settings.preset).toBe("competition");
  expect(await play(restored, 500, true)).toEqual([4, 500, 1000, true]);
});

test("1000 seeded games map display positions back to the stored correct option", async () => {
  for (let i = 0; i < 1000; i++) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const settings = arenaDefaults(i % 2 ? "assessment" : "competition");
    settings.showCorrect = true;
    const game = await ArenaRound.create(
      {
        schema: 2,
        title: "Quiz",
        version: "1",
        id: "id",
        themes: [{ name: "Theme", questions: [question] }],
      },
      "revision",
      settings,
      seed,
    );
    await game.join("p", 0);
    game.command({ t: "arena_start", id: "s" }, 0);
    const view = game.reconnect("p", 0)?.question;
    const display = view?.options?.indexOf("E");
    expect(game.answer("p", "q000", display, 10000)).toEqual({ stored: true });
    game.command({ t: "arena_reveal", id: "r" }, 10000);
    const reveal = game.reconnect("p", 10000);
    expect(reveal?.me?.correct).toBeTrue();
    expect(reveal?.me?.points).toBe(i % 2 ? 1000 : 750);
    expect(reveal?.question?.correctIndex).toBe(display);
  }
});
