import { setLanguagePref } from "../../i18n";
import { errorText } from "./stored";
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

describe("refusal messages", () => {
  test("ROOM_LIMIT, CONFLICT, PREVIEW_ONLY and ROOMS_PAUSED have their own localized line", () => {
    for (const lang of ["en", "ru"] as const) {
      setLanguagePref(lang);
      const lines = ["ROOM_LIMIT", "CONFLICT", "PREVIEW_ONLY", "ROOMS_PAUSED"].map((code) =>
        errorText(
          new ApiError(code === "ROOMS_PAUSED" ? 503 : code === "PREVIEW_ONLY" ? 403 : 409, code),
        ),
      );
      expect(new Set(lines).size).toBe(4);
      expect(lines).not.toContain(errorText(new Error("x")));
    }
  });
});
