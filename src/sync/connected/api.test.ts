import { describe, expect, test } from "bun:test";
import { ApiError, definitiveRefusal, newCreateAttempt } from "./api";

describe("create attempt", () => {
  test("a lost answer is retried; only a definitive 4xx spends the attempt", () => {
    for (const status of [0, 408, 429, 500, 503]) {
      expect(definitiveRefusal(new ApiError(status, "X"))).toBe(false);
    }
    for (const status of [400, 401, 403, 409, 413]) {
      expect(definitiveRefusal(new ApiError(status, "X"))).toBe(true);
    }
    expect(definitiveRefusal(new Error("x"))).toBe(false);
  });

  test("keys and tokens have the contract's shape and never repeat", () => {
    const a = newCreateAttempt();
    expect(a.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newCreateAttempt().key).not.toBe(a.key);
  });
});
