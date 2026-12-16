import { expect, test } from "bun:test";
import { elapsedTime, speedPoints, grade } from "./grading";
import { ArenaRound, arenaDefaults } from "./arena";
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
