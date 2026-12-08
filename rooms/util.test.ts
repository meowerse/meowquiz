import { describe, expect, test } from "bun:test";
import { CODE_ALPHABET, ctEqual, newCode, newToken, sha256Hex, TOKEN_PATTERN } from "./util";

describe("sync helpers", () => {
  test("sha256 matches the platform hasher, including padding edge lengths", () => {
    for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 1000]) {
      const text = "é".repeat(length);
      expect(sha256Hex(text)).toBe(new Bun.CryptoHasher("sha256").update(text).digest("hex"));
    }
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("tokens and codes use the documented shapes", () => {
    expect(newToken()).toMatch(TOKEN_PATTERN);
    expect(newToken()).not.toBe(newToken());
    const code = newCode(8);
    expect(code).toHaveLength(8);
    for (const ch of code) expect(CODE_ALPHABET).toContain(ch);
  });

  test("ctEqual compares by value", () => {
    expect(ctEqual("abc", "abc")).toBe(true);
    expect(ctEqual("abc", "abd")).toBe(false);
    expect(ctEqual("abc", "abcd")).toBe(false);
  });
});

describe("i18n without DOM globals", () => {
  test("a fresh module with no navigator/localStorage/document resolves to Russian and validates", async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: undefined, configurable: true });
    try {
      expect(g["document"]).toBeUndefined();
      expect(g["localStorage"]).toBeUndefined();
      // The query makes Bun evaluate a fresh module instance (initial state is read at import).
      const specifier = "../src/i18n/index.ts?workers";
      const fresh = (await import(specifier)) as typeof import("../src/i18n");
      expect(fresh.getLanguage()).toBe("ru");
      expect(fresh.t("val.titleMissing")).toBe("Не заполнено название набора");
      const { validateStructure, createBlankQuiz } = await import("../src/core/quiz");
      const quiz = createBlankQuiz();
      quiz.title = "";
      expect(validateStructure(quiz).length).toBeGreaterThan(0);
    } finally {
      if (saved) Object.defineProperty(globalThis, "navigator", saved);
    }
  });
});
