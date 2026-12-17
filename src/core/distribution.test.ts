import { describe, expect, test } from "bun:test";
import { createDemoQuiz, distributionHeld, parseQuiz, serializeQuiz, usesNewContent } from "./quiz";

function withOptions(n: number) {
  const quiz = createDemoQuiz("en");
  const q = quiz.themes.flatMap((theme) => theme.questions).find((c) => c.type === "choice");
  if (q?.type !== "choice") throw new Error("no choice question");
  q.options = Array.from({ length: n }, (_, i) => `o${i}`);
  q.correctIndex = 0;
  return quiz;
}

function withMulti() {
  return parseQuiz(
    {
      schema: 3,
      title: "Multi",
      version: "1",
      themes: [
        {
          name: "T",
          questions: [{ type: "multi", text: "Q", options: ["a", "b", "c"], correct: [0, 2] }],
        },
      ],
    },
    "multi",
  );
}

describe("new-format content is distributable behind the compatibility guard", () => {
  test("old clients still see 2/3/5/6 options, schema 3 and multi as new content", () => {
    expect(usesNewContent(createDemoQuiz("en"))).toBe(false);
    for (const n of [2, 3, 5, 6]) {
      expect(usesNewContent(withOptions(n))).toBe(true);
      expect(distributionHeld(withOptions(n))).toBe(false);
      expect(distributionHeld(withOptions(n), false)).toBe(true);
    }
    expect(
      usesNewContent(parseQuiz({ schema: 3, title: "T", version: "1", themes: [] }, "x")),
    ).toBe(true);
    expect(usesNewContent(withMulti())).toBe(true);
    expect(distributionHeld(withMulti())).toBe(false);
    expect(serializeQuiz(withMulti()).schema).toBe(3);
  });
});
