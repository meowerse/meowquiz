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
const doc = (questions: unknown[], schema = 2) => ({
  schema,
  title: "T",
  version: "1",
  themes: [{ name: "Th", questions }],
});
const fp = (d: unknown): string => fingerprintText(parseQuiz(d, "q"));

describe("content fingerprint over every option and unsupported questions", () => {
  test.each([2, 3, 4, 6])("a choice with %i options covers each option", (n) => {
    const opts = Array.from({ length: n }, (_, i) => `opt${i}`);
    const base = fp(doc([choice(opts)]));
    expect(base).toContain(`opt${n - 1}`);
    // reordering the options does not change it; changing any one does
    expect(fp(doc([choice([...opts].toReversed(), n - 1)]))).toBe(base);
    for (let i = 0; i < n; i += 1)
      expect(fp(doc([choice(opts.map((o, j) => (j === i ? "changed" : o)))]))).not.toBe(base);
  });

  test("an unsupported question is covered by its canonical raw JSON: key order and notes do not matter, content does", () => {
    const a = {
      type: "multi",
      text: "Q",
      options: ["x", "y"],
      correct: [0],
      extra: { b: 1, a: 2 },
    };
    const b = {
      extra: { a: 2, b: 1 },
      correct: [0],
      options: ["x", "y"],
      text: "Q",
      type: "multi",
      notes: "N",
    };
    expect(fp(doc([a], 3))).toBe(fp(doc([b], 3)));
    expect(fp(doc([a], 3))).toContain("multi");
    expect(fp(doc([{ ...a, correct: [1] }], 3))).not.toBe(fp(doc([a], 3)));
    // an unsupported question is not mistaken for a text or choice one
    expect(fp(doc([a], 3))).not.toBe(fp(doc([{ type: "text", text: "Q", answer: "x" }], 3)));
  });
});

describe("distribution hold on the public library (PUBLIC_NEW_CONTENT)", () => {
  test("the server flag is off", () => {
    expect(PUBLIC_NEW_CONTENT).toBe(false);
  });

  test.each([
    ["schema 3", doc([{ type: "text", text: "Q", answer: "A" }], 3)],
    ["an unsupported question", doc([{ type: "number", text: "Q", answer: 4 }], 3)],
    ["a 2-option choice", doc([choice(["a", "b"])])],
    ["a 6-option choice", doc([choice(["a", "b", "c", "d", "e", "f"], 5)])],
  ])("snapshotOf holds %s", async (_name, d) => {
    expect(await snapshotOf(d)).toBe("held");
  });

  test("a 4-option choice and a text quiz still publish; notes are stripped from the stored text", async () => {
    const ok = doc([
      { type: "text", text: "Q", answer: "A", notes: "SECRET" },
      choice(["a", "b", "c", "d"], 2),
    ]);
    const snap = await snapshotOf(ok);
    expect(snap).not.toBe("held");
    expect(snap).not.toBe("empty");
    if (typeof snap !== "string") expect(snap.text).not.toContain("SECRET");
  });

  test("publish and a new version are refused with QUIZ_INVALID and leave nothing behind", async () => {
    const t = makePub();
    const live = await t.publish(ALICE, doc([choice(["a", "b", "c", "d"])]));
    for (const bad of [
      doc([choice(["a", "b", "c"])]),
      doc([{ type: "number", text: "Q", answer: 1 }], 3),
    ]) {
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
    }
    expect((t.db.query("SELECT COUNT(*) AS n FROM pub_listings").get() as { n: number }).n).toBe(1);
  });
});
