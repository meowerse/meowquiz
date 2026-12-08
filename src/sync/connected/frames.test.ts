import { describe, expect, test } from "bun:test";
import { idleView, type SessionView } from "../../contracts/session";
import { expireVerdict, toSessionView } from "./frames";

function verdictView(returnAt: number | null, answered = 1, total = 5): SessionView {
  return {
    ...idleView("s"),
    stage: "verdict",
    answered: Array.from({ length: answered }, (_, i) => `0:${i}`),
    totalQuestions: total,
    verdict: { correct: true, awarded: 100, teamName: "A", returnAt, returnMs: 5000 },
  };
}

describe("verdict expiry on room clients", () => {
  test("before returnAt nothing changes; after it the board returns", () => {
    const view = verdictView(10_000);
    expect(expireVerdict(view, 9_999)).toBe(view);
    const gone = expireVerdict(view, 10_000);
    expect(gone).toMatchObject({ stage: "board", verdict: null, reveal: false });
  });

  test("the last question returns to the results, a held verdict never expires", () => {
    expect(expireVerdict(verdictView(1, 5, 5), 2).stage).toBe("results");
    const held = verdictView(null);
    expect(expireVerdict(held, 10 ** 12)).toBe(held);
  });

  test("returnAt is rebased from the server clock like the timer deadline", () => {
    const raw = { ...verdictView(60_000), quiz: undefined, seq: undefined };
    const view = toSessionView(raw, 3, null, 50_000, 1_000);
    // server says 10 s remain; the local clock reads 1_000, so 11_000 locally
    expect(view?.verdict?.returnAt).toBe(11_000);
  });

  test("a verdict from an older server (no countdown fields) is accepted as manual", () => {
    const raw: Record<string, unknown> = { ...verdictView(null), quiz: undefined, seq: undefined };
    raw["verdict"] = { correct: true, awarded: 100, teamName: "A" };
    const view = toSessionView(raw, 3, null, 50_000, 1_000);
    expect(view?.verdict).toEqual({
      correct: true,
      awarded: 100,
      teamName: "A",
      returnAt: null,
      returnMs: 0,
    });
  });
});
