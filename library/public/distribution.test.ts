import { describe, expect, test } from "bun:test";
import { contentHash } from "../../src/core/content-hash";
import { parseQuiz } from "../../src/core/quiz";
import { fingerprintText } from "./fingerprint";
import { PUBLIC_NEW_CONTENT } from "./protocol";
import { snapshotOf } from "./core";
import { ALICE, makePub } from "./test-public";

const choice = (options: string[], correct = 0) => ({
  type: "choice",
  text: "Q",
  options,
  correct,
});
const multi = (options: string[], correct: number[]) => ({
  type: "multi",
  text: "Q",
  options,
  correct,
});
const doc = (questions: unknown[], schema = 2) => ({
  schema,
  title: "T",
  version: "1",
  themes: [{ name: "Th", questions }],
});
const fp = (d: unknown): string => fingerprintText(parseQuiz(d, "q"));

describe("content fingerprint over every option, multi sets and unsupported questions", () => {
  test.each([2, 3, 4, 6])("a choice with %i options covers each option", (n) => {
    const opts = Array.from({ length: n }, (_, i) => `opt${i}`);
    const base = fp(doc([choice(opts)]));
    expect(base).toContain(`opt${n - 1}`);
    // reordering the options does not change it; changing any one does
    expect(fp(doc([choice([...opts].toReversed(), n - 1)]))).toBe(base);
    for (let i = 0; i < n; i += 1)
      expect(fp(doc([choice(opts.map((o, j) => (j === i ? "changed" : o)))]))).not.toBe(base);
  });

  test("a multiple-correct question covers the whole set, ignores order and changes with any answer", () => {
    const base = fp(doc([multi(["x", "y", "z"], [0, 2])], 3));
    expect(base).toContain('"m"');
    expect(base).toContain("z");
    expect(fp(doc([multi(["z", "y", "x"], [2, 0])], 3))).toBe(base);
    expect(fp(doc([multi(["x", "y", "z"], [0, 1])], 3))).not.toBe(base);
    expect(fp(doc([multi(["x", "y", "z"], [0])], 3))).not.toBe(base);
    expect(fp(doc([multi(["x", "y", "w"], [0, 2])], 3))).not.toBe(base);
  });

  test("an unsupported question is covered by its canonical raw JSON: key order and notes do not matter, content does", () => {
    const a = {
      type: "number",
      text: "Q",
      answer: 42,
      extra: { b: 1, a: 2 },
    };
    const b = {
      extra: { a: 2, b: 1 },
      answer: 42,
      text: "Q",
      type: "number",
      notes: "N",
    };
    expect(fp(doc([a], 3))).toBe(fp(doc([b], 3)));
    expect(fp(doc([a], 3))).toContain("number");
    expect(fp(doc([{ ...a, answer: 43 }], 3))).not.toBe(fp(doc([a], 3)));
    // an unsupported question is not mistaken for a text, choice or multi one
    expect(fp(doc([a], 3))).not.toBe(fp(doc([{ type: "text", text: "Q", answer: "42" }], 3)));
  });
});

describe("distribution on the public library (PUBLIC_NEW_CONTENT)", () => {
  test("the server flag follows the compatibility guard", () => {
    expect(PUBLIC_NEW_CONTENT).toBe(true);
  });

  test.each([
    ["an unsupported question", doc([{ type: "number", text: "Q", answer: 4 }], 3)],
    [
      "an unknown capability",
      { ...doc([{ type: "text", text: "Q", answer: "A" }], 3), requires: ["future"] },
    ],
    ["an invalid multi set", doc([multi(["a", "b"], [0, 0])], 3)],
    ["an empty multi set", doc([multi(["a", "b"], [])], 3)],
  ])("snapshotOf holds %s", async (_name, d) => {
    expect(await snapshotOf(d)).toBe("held");
  });

  test.each([
    ["an obsolete 2-option choice", doc([choice(["a", "b"])])],
    ["an obsolete 6-option choice", doc([choice(["a", "b", "c", "d", "e", "f"], 5)])],
    ["schema 3 text", doc([{ type: "text", text: "Q", answer: "A" }], 3)],
    ["a multiple-correct question", doc([multi(["a", "b", "c"], [0, 2])], 3)],
  ])("snapshotOf accepts %s now that the guard is deployed", async (_name, d) => {
    const snap = await snapshotOf(d);
    expect(snap).not.toBe("held");
    expect(snap).not.toBe("empty");
  });

  test("notes are stripped from stored text and the multi answer set is preserved", async () => {
    const ok = doc(
      [
        { type: "text", text: "Q", answer: "A", notes: "SECRET" },
        { ...multi(["a", "b", "c"], [0, 2]), notes: "SECRET_MULTI" },
      ],
      3,
    );
    const snap = await snapshotOf(ok);
    expect(snap).not.toBe("held");
    expect(snap).not.toBe("empty");
    if (typeof snap !== "string") {
      expect(snap.text).not.toContain("SECRET");
      expect(JSON.parse(snap.text).themes[0].questions[1]).toMatchObject({
        type: "multi",
        options: ["a", "b", "c"],
        correct: [0, 2],
      });
    }
  });

  test("multi quizzes publish and open; unsupported questions are refused without writes", async () => {
    const t = makePub();
    const good = doc([multi(["a", "b", "c"], [0, 2])], 3);
    const live = await t.publish(ALICE, good);
    expect(live.state).toBe("live");
    const opened = await t.pub.open(live.pid, "play", "kh");
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.value.doc).toEqual(good);

    const bad = doc([{ type: "number", text: "Q", answer: 1 }], 3);
    const src = await t.save(ALICE, bad);
    expect(await t.pub.publish(ALICE, t.input(src))).toMatchObject({
      ok: false,
      code: "QUIZ_INVALID",
    });
    const hash = await contentHash(bad);
    t.db.exec(
      `INSERT INTO revisions (sub, uid, rev, content_hash, doc, refs, bytes, created_at) VALUES ('${ALICE}', '${live.srcUid}', 2, '${hash}', '${JSON.stringify(bad)}', '[]', 10, 1)`,
    );
    expect(await t.pub.newVersion(ALICE, live.pid, { rev: 2, hash })).toMatchObject({
      ok: false,
      code: "QUIZ_INVALID",
    });
    t.db.exec("DELETE FROM revisions WHERE rev = 2");
    expect((t.db.query("SELECT COUNT(*) AS n FROM pub_listings").get() as { n: number }).n).toBe(1);
  });
});
