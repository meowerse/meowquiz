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
