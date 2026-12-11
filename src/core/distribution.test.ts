import { describe, expect, test } from "bun:test";
import { createDemoQuiz, distributionHeld, parseQuiz, usesNewContent } from "./quiz";
import { serializeQuiz } from "./quiz";
import { ApiError, createRoom } from "../sync/connected/api";

function withOptions(n: number) {
  const quiz = createDemoQuiz("en");
  const q = quiz.themes.flatMap((theme) => theme.questions).find((c) => c.type === "choice");
  if (q?.type !== "choice") throw new Error("no choice question");
  q.options = Array.from({ length: n }, (_, i) => `o${i}`);
  q.correctIndex = 0;
  return quiz;
}

describe("distribution of new-format content is held until the guard is deployed", () => {
  test("the demo quiz (4 options) is distributable; 2/3/5/6 options, true/false and schema 3 are held", () => {
    expect(usesNewContent(createDemoQuiz("en"))).toBe(false);
    for (const n of [2, 3, 5, 6]) {
      expect(distributionHeld(withOptions(n))).toBe(true);
      expect(distributionHeld(withOptions(n), true)).toBe(false); // after the flag flips
    }
    expect(
      distributionHeld(parseQuiz({ schema: 3, title: "T", version: "1", themes: [] }, "x")),
    ).toBe(true);
  });

  test("creating a room with held content is refused locally, before any request", async () => {
    const auth = { headers: () => ({}) } as unknown as Parameters<typeof createRoom>[0];
    const wire = serializeQuiz(withOptions(6));
    const err = await createRoom(auth, wire, ["A", "B"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("QUIZ_INVALID");
    expect((err as ApiError).status).toBe(422);
  });
});
