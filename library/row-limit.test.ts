import { describe, expect, test } from "bun:test";
import { LIMITS } from "./protocol";
import { SUB, body, gen, makeLibrary, uidOf } from "./test-harness";

/** D1: a row, string or BLOB is at most 2 MB. The stored `doc` is capped at LIMITS.docBytes UTF-8 bytes. */
const D1_MAX_ROW = 2 * 1024 * 1024;
/** Longest MediaName ("<24 hex>.jpeg") as a JSON string element: quotes and comma included. */
const MAX_REF_JSON = 24 + 1 + 4 + 3;

/** `n` 4-byte (astral) characters spread over questions (multibyte worst case per character). */
function astralDoc(n: number) {
  const per = 400;
  const questions = Array.from({ length: Math.ceil(n / per) }, (_u, q) => ({
    type: "text",
    text: "😀".repeat(Math.min(per, n - q * per)),
    answer: "a",
  }));
  return { schema: 2, title: "T", version: "1", themes: [{ name: "A", questions }] };
}

describe("D1 2 MB row limit vs quiz revision storage", () => {
  test("the largest accepted multibyte revision is capped on UTF-8 bytes, far below 2 MB", async () => {
    const { lib, d1 } = makeLibrary();
    const g = await gen(lib);
    let probe = 0;
    const tryPut = async (n: number) =>
      lib.put(SUB, uidOf(++probe), g, await body(astralDoc(n), 0));
    // binary search the largest accepted character count (each accepted probe is its own quiz)
    let lo = 1;
    let hi = LIMITS.docBytes / 4 + 2000;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((await tryPut(mid)).ok) lo = mid;
      else hi = mid - 1;
    }
    expect(lo).toBeLessThanOrEqual(LIMITS.docBytes / 4); // 4 bytes per character: never more
    expect(lo).toBeGreaterThan(LIMITS.docBytes / 4 - 2000); // the cap, not a schema limit, stops it
    const max = await d1
      .prepare("SELECT MAX(length(CAST(doc AS BLOB))) AS d, MAX(bytes) AS b FROM revisions")
      .first<{ d: number; b: number }>();
    expect(max?.d).toBe(max?.b);
    expect(max?.d).toBeLessThanOrEqual(LIMITS.docBytes);
    // doc + refs JSON (<= 64 names) + a generous 4 KB for every other column
    const row = LIMITS.docBytes + LIMITS.refsPerQuiz * MAX_REF_JSON + 4096;
    expect(row).toBeLessThan(D1_MAX_ROW / 7);
  });

  test("a document over the byte cap is refused although it is under the cap in characters", async () => {
    const { lib } = makeLibrary();
    const g = await gen(lib);
    const r = await lib.put(SUB, uidOf(1), g, await body(astralDoc(LIMITS.docBytes / 4 + 2000), 0));
    expect(!r.ok && r.code).toBe("TOO_LARGE");
  });
});
