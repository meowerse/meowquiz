import { describe, expect, test } from "bun:test";
import legacyArray from "../../fixtures/legacy-array.json";
import schema2 from "../../fixtures/schema2-media.json";
import future from "../../fixtures/schema3-future.json";
import { sha256Hex } from "../../rooms/util";
import { toAudienceQuiz } from "../contracts/session";
import {
  isPlayable,
  isReadOnly,
  parseQuiz,
  questionAt,
  serializeQuizText,
  validateQuiz,
} from "./quiz";

const canon = (value: unknown): string => serializeQuizText(parseQuiz(value, "q"));
const hash = (value: unknown): string => sha256Hex(canon(value));

/** What every pre-guard client does on load + save: keep only text/choice, drop every other key. */
function oldClientRoundTrip(raw: unknown): unknown {
  const doc = raw as {
    title: string;
    version: string;
    themes: { name: string; questions: Record<string, unknown>[] }[];
  };
  return {
    schema: 2,
    title: doc.title,
    version: doc.version,
    themes: doc.themes.map((theme) => ({
      name: theme.name,
      questions: theme.questions.map((q) =>
        q.type === "choice"
          ? { type: "choice", text: q.text, options: q.options, correct: q.correct }
          : { type: "text", text: q.text, answer: typeof q.answer === "string" ? q.answer : "" },
      ),
    })),
  };
}

describe("schema 2 parsing is frozen (hash pin)", () => {
  const legacyDict = {
    id: "x",
    title: "Legacy dict",
    version: "0.9",
    themes: [
      {
        name: "T",
        questions: [
          { type: 0, text: "q", answer: "a" },
          { type: 1, text: "w", answer: ["1", "2", "3", "4"], correct: 2 },
          { text: "no type", options: ["a", "b"], correct: 1, extra: "dropped" },
        ],
      },
    ],
  };
  // Hashes computed on origin/main before this change: they must never move.
  const unknownOnSchema2 = {
    schema: 2,
    title: "Frozen",
    extraKey: 1,
    themes: [
      {
        name: "T",
        color: "red",
        questions: [
          { type: "multi", text: "q", options: ["a", "b"], correct: [0] },
          { type: "number", text: "n", answer: 42 },
          { type: "text", text: "t", answer: "a", accepted: ["x"] },
        ],
      },
    ],
  };
  test.each([
    [
      "legacy array",
      legacyArray,
      "6155833872de504dbe04977e0e62f98eb9751d03511791fb6248ae7b58fb4e48",
    ],
    ["schema 2 media", schema2, "2d4ec27efefd96e1b5f3c811882781064e6d35af1740271bc1b541b736099f99"],
    ["legacy dict", legacyDict, "17c9151ae56bde7f619902d09c22f52b80fbc918d9b8a855ecb61bb373f40fc1"],
    [
      "unknown keys on schema 2",
      unknownOnSchema2,
      "ec21ad717788223321487ca7d7b93b2ac8efd86a08c1f04b4c7bb37650d6d0fa",
    ],
  ])("%s", (_name, doc, expected) => {
    expect(hash(doc)).toBe(expected);
  });
});

describe("schema 3 passthrough", () => {
  test("unknown types and keys at every level round-trip byte-identical", () => {
    const wire = JSON.parse(canon(future)) as Record<string, unknown>;
    expect(wire).toEqual(JSON.parse(JSON.stringify(future)));
    expect(canon(wire)).toBe(canon(future)); // stable: no sync loop
  });

  test("the old client round trip loses content: this is what the guard prevents", () => {
    const lossy = oldClientRoundTrip(future);
    expect(canon(lossy)).not.toBe(canon(future));
  });

  test("a quiz with an unsupported question is read-only, unplayable, never projected", () => {
    const quiz = parseQuiz(future, "f");
    expect(quiz.schema).toBe(3);
    expect(isReadOnly(quiz)).toBe(true);
    expect(isPlayable(quiz)).toBe(false);
    expect(validateQuiz(quiz).length).toBeGreaterThan(0);
    // multi is known now; the trailing number question is still unsupported.
    expect(questionAt(quiz, 0, 2)).toMatchObject({ type: "multi", correctIndexes: [0, 2] });
    expect(questionAt(quiz, 0, 3)).toBeNull();
    expect(questionAt(quiz, 0, 0)?.type).toBe("text");
    expect(() => toAudienceQuiz(quiz)).toThrow("unsupported");
  });

  test("schema 3 with multiple-correct questions alone is editable, playable and round-trips", () => {
    const doc = {
      schema: 3,
      title: "Multi",
      version: "1",
      themes: [
        {
          name: "A",
          questions: [
            { type: "multi", text: "Pick two", options: ["a", "b", "c"], correct: [0, 2] },
            { type: "choice", text: "One", options: ["a", "b"], correct: 1 },
          ],
        },
      ],
    };
    const quiz = parseQuiz(doc, "m");
    expect(isReadOnly(quiz)).toBe(false);
    expect(isPlayable(quiz)).toBe(true);
    expect(questionAt(quiz, 0, 0)).toMatchObject({
      type: "multi",
      options: ["a", "b", "c"],
      correctIndexes: [0, 2],
    });
    expect(JSON.parse(canon(doc))).toEqual(doc);
  });

  test("schema 3 with only known types stays schema 3 and is playable", () => {
    const doc = {
      schema: 3,
      title: "T",
      version: "1",
      themes: [{ name: "A", questions: [{ type: "text", text: "q", answer: "a", hint: "h" }] }],
    };
    const quiz = parseQuiz(doc, "k");
    expect(isReadOnly(quiz)).toBe(false);
    expect(isPlayable(quiz)).toBe(true);
    expect(JSON.parse(canon(doc))).toEqual(doc);
  });

  test("an unknown required capability makes a known-types quiz read-only; a malformed one too", () => {
    const base = { schema: 3, title: "T", version: "1", themes: [] };
    expect(isReadOnly(parseQuiz({ ...base, requires: ["multi"] }, "r"))).toBe(true);
    expect(isReadOnly(parseQuiz({ ...base, requires: [] }, "r"))).toBe(false);
    expect(isReadOnly(parseQuiz({ ...base, requires: "multi" }, "r"))).toBe(true);
    expect(isReadOnly(parseQuiz({ ...base, requires: [1] }, "r"))).toBe(true);
    // preserved on save
    expect(JSON.parse(canon({ ...base, requires: ["multi"] })).requires).toEqual(["multi"]);
    // schema 2 ignores the key (frozen parsing)
    expect(isReadOnly(parseQuiz({ ...base, schema: 2, requires: ["multi"] }, "r"))).toBe(false);
  });

  test("a schema above the known maximum is read-only even with known types", () => {
    const quiz = parseQuiz({ schema: 9, title: "T", version: "1", themes: [] }, "n");
    expect(isReadOnly(quiz)).toBe(true);
    expect(JSON.parse(canon({ schema: 9, title: "T", version: "1", themes: [], z: 1 }))).toEqual({
      schema: 9,
      title: "T",
      version: "1",
      themes: [],
      z: 1,
    });
  });
});
