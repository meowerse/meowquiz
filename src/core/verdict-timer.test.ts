import { describe, expect, test } from "bun:test";
import { holdVerdict, newVerdict, verdictDue, verdictRemainingMs } from "./verdict-timer";

const base = { correct: true, awarded: 200, teamName: "A" };

describe("verdict auto-return", () => {
  test("off or invalid delay never arms", () => {
    for (const seconds of [0, -1, 4, 11, Number.NaN]) {
      const v = newVerdict(base, seconds, 1000);
      expect(v.returnAt).toBeNull();
      expect(verdictDue(v, 10 ** 12)).toBe(false);
    }
  });

  test("armed countdown runs on the caller's clock", () => {
    const v = newVerdict(base, 5, 1000);
    expect(v).toMatchObject({ returnAt: 6000, returnMs: 5000 });
    expect(verdictRemainingMs(v, 1000)).toBe(5000);
    expect(verdictRemainingMs(v, 5999)).toBe(1);
    expect(verdictDue(v, 5999)).toBe(false);
    expect(verdictDue(v, 6000)).toBe(true);
    expect(verdictRemainingMs(v, 9000)).toBe(0);
  });

  test("hold cancels for good and keeps the verdict", () => {
    const held = holdVerdict(newVerdict(base, 3, 0));
    expect(held).toMatchObject({ correct: true, awarded: 200, returnAt: null });
    expect(verdictRemainingMs(held, 0)).toBeNull();
    expect(verdictDue(held, 10 ** 9)).toBe(false);
    expect(verdictDue(null, 0)).toBe(false);
  });
});
