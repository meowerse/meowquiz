import { describe, expect, test } from "bun:test";
import { latestWins } from "./latest-wins";

describe("latestWins", () => {
  test("a stale transition callback never adopts an older view, in either firing order", () => {
    for (const order of [
      [1, 0],
      [0, 1],
    ] as const) {
      const applied: string[] = [];
      const pending: (() => void)[] = [];
      const staged = latestWins<string>((v) => applied.push(v));
      staged.request("old", (adopt) => pending.push(adopt));
      staged.request("new", (adopt) => pending.push(adopt));
      for (const index of order) pending[index]?.();
      expect(applied).toEqual(["new"]);
    }
  });

  test("an immediate update after a pending transition also cancels it", () => {
    const applied: string[] = [];
    const late: (() => void)[] = [];
    const staged = latestWins<string>((v) => applied.push(v));
    staged.request("a", (adopt) => late.push(adopt));
    staged.request("b", (adopt) => adopt());
    late[0]?.();
    expect(applied).toEqual(["b"]);
  });
});
