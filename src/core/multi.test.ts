import { describe, expect, test } from "bun:test";
import type { Quiz, QuizWire } from "../contracts/quiz";
import { isSessionView } from "../contracts/sync";
import { toAudienceQuiz } from "../contracts/session";
import { setLanguagePref } from "../i18n";
import { grade, sameSet } from "./grading";
import {
  cloneQuiz,
  isPlayable,
  isReadOnly,
  losslessQuiz,
  optionAnswerText,
  parseCapabilityHeader,
  parseQuiz,
  questionAt,
  requiredCapabilities,
  serializeQuiz,
  serializeQuizText,
  validateQuiz,
} from "./quiz";
import { GameSession } from "./session";
import { createSessionView } from "../sync/protocol";

const multiWire = (options: string[] = ["a", "b", "c"], correct: number[] = [0, 2]): QuizWire => ({
  schema: 3,
  title: "Multi",
  version: "1",
  themes: [{ name: "T", questions: [{ type: "multi", text: "Pick", options, correct }] }],
});

const multiQuiz = (): Quiz => parseQuiz(multiWire(), "m");

describe("multiple-correct document shape", () => {
  test("parses schema 3 multi, maps correct to correctIndexes and round-trips byte-identically", () => {
    const quiz = multiQuiz();
    expect(quiz.schema).toBe(3);
    expect(questionAt(quiz, 0, 0)).toEqual({
      type: "multi",
      text: "Pick",
      options: ["a", "b", "c"],
      correctIndexes: [0, 2],
    });
    expect(isPlayable(quiz)).toBe(true);
    expect(isReadOnly(quiz)).toBe(false);
    const text = serializeQuizText(quiz);
    expect(JSON.parse(text)).toEqual(multiWire());
    expect(losslessQuiz(multiWire())).toBe(true);
  });

  test("schema 2 stays frozen: a type multi question is not reinterpreted there", () => {
    const legacy = {
      schema: 2,
      title: "Frozen",
      version: "1.0.0",
      themes: [
        {
          name: "T",
          questions: [{ type: "multi", text: "Pick", options: ["a", "b"], correct: [0] }],
        },
      ],
    };
    const quiz = parseQuiz(legacy, "legacy");
    expect(questionAt(quiz, 0, 0)?.type).not.toBe("multi");
    expect(serializeQuiz(quiz).schema).toBe(2);
  });

  test("serialization bumps a schema-2 quiz holding multi to schema 3", () => {
    const quiz = multiQuiz();
    quiz.schema = 2;
    expect(serializeQuiz(quiz).schema).toBe(3);
  });

  test("unknown schema-3 types remain unsupported and read-only", () => {
    const quiz = parseQuiz(
      {
        schema: 3,
        title: "Future",
        version: "1",
        themes: [{ name: "T", questions: [{ type: "poll", text: "?", options: ["a"] }] }],
      },
      "f",
    );
    expect(isReadOnly(quiz)).toBe(true);
    expect(isPlayable(quiz)).toBe(false);
    expect(questionAt(quiz, 0, 0)).toBeNull();
    expect(JSON.parse(serializeQuizText(quiz)).themes[0].questions[0]).toEqual({
      type: "poll",
      text: "?",
      options: ["a"],
    });
  });

  test("validation rejects empty, duplicate and out-of-range correct sets plus option errors", () => {
    setLanguagePref("en");
    try {
      const cases: Array<[string, QuizWire]> = [
        ["empty correct", multiWire(["a", "b"], [])],
        ["duplicate correct", multiWire(["a", "b", "c"], [0, 0])],
        ["out of range", multiWire(["a", "b", "c"], [0, 3])],
        ["negative", multiWire(["a", "b", "c"], [-1])],
        [
          "non-integer",
          {
            ...multiWire(),
            themes: [
              {
                name: "T",
                questions: [{ type: "multi", text: "Pick", options: ["a", "b"], correct: [0.5] }],
              },
            ],
          },
        ],
        ["too few options", multiWire(["a"], [0])],
        ["empty option", multiWire(["a", " "], [0])],
        ["duplicate option", multiWire(["a", "A"], [0])],
      ];
      for (const [name, doc] of cases) {
        const errors = validateQuiz(parseQuiz(doc, "q")).join("\n");
        expect(errors.length, name).toBeGreaterThan(0);
      }
      expect(validateQuiz(parseQuiz(multiWire(), "q"))).toEqual([]);
    } finally {
      setLanguagePref("auto");
    }
  });

  test("capabilities include question-multiple and option variance; writer header covers it", () => {
    expect([...requiredCapabilities(multiWire())].toSorted()).toEqual([
      "options-variable",
      "question-multiple",
      "schema-3",
    ]);
    expect([...requiredCapabilities(multiWire(["a", "b", "c", "d"], [0, 3]))].toSorted()).toEqual([
      "question-multiple",
      "schema-3",
    ]);
    expect(
      [...parseCapabilityHeader("options-variable, question-multiple, bogus")].toSorted(),
    ).toEqual(["options-variable", "question-multiple"]);
    const requiresKnown = { ...multiWire(), requires: ["question-multiple"] };
    expect(isReadOnly(parseQuiz(requiresKnown, "r"))).toBe(false);
    const requiresUnknown = { ...multiWire(), requires: ["future-vote"] };
    expect(isReadOnly(parseQuiz(requiresUnknown, "r"))).toBe(true);
  });

  test("the audience copy and answer helper never expose the answer set", () => {
    const quiz = multiQuiz();
    const audience = toAudienceQuiz(quiz);
    const serialized = JSON.stringify(audience);
    expect(serialized).toContain('"type":"multi"');
    expect(serialized).toContain('"options":["a","b","c"]');
    expect(serialized).not.toContain("correct");
    expect(serialized).not.toContain("correctIndexes");
    expect(optionAnswerText(questionAt(quiz, 0, 0) as never)).toBe("A. a; C. c");
    const copy = cloneQuiz(quiz);
    const q = questionAt(copy, 0, 0);
    if (q?.type === "multi") {
      q.options.push("d");
      q.correctIndexes.push(3);
    }
    expect(questionAt(quiz, 0, 0)).toMatchObject({
      options: ["a", "b", "c"],
      correctIndexes: [0, 2],
    });
  });
});

describe("exact-set grading and Board session", () => {
  const question = {
    type: "multi" as const,
    text: "Pick",
    options: ["a", "b", "c", "d"],
    correctIndexes: [0, 2],
  };

  test("grade accepts exactly the correct set in any order and rejects subsets, supersets and malformed input", () => {
    expect(grade(question, [0, 2])).toBe(true);
    expect(grade(question, [2, 0])).toBe(true);
    for (const wrong of [[0], [2], [0, 1, 2], [1, 3], [], [0, 0], [0, 4], [-1, 2], "0,2", null]) {
      expect(grade(question, wrong)).toBe(false);
    }
    expect(sameSet([0, 2], [2, 0])).toBe(true);
    expect(sameSet([0, 0], [0])).toBe(false);
    expect(sameSet([0, 1], [0, 0])).toBe(false);
    expect(grade({ ...question, correctIndexes: [0, 0] }, [0, 1])).toBe(false);
    expect(grade({ type: "choice", text: "q", options: ["a", "b"], correctIndex: 1 }, 1)).toBe(
      true,
    );
    expect(grade({ type: "choice", text: "q", options: ["a", "b"], correctIndex: 1 }, [1])).toBe(
      false,
    );
  });

  test("Board toggles a set, grades exact matches and survives checkpoint + reload", () => {
    const quiz = multiQuiz();
    const session = GameSession.create(quiz, ["A", "B"]);
    expect(session.openQuestion(0, 0)).toBe(true);
    expect(session.pickOption(0)).toBe(false);
    expect(session.toggleOption(0)).toBe(true);
    expect(session.toggleOption(2)).toBe(true);
    expect(session.toggleOption(4)).toBe(false);
    expect(session.pickedOptions).toEqual([0, 2]);
    expect(session.reveal).toBe(false);
    expect(session.pickedCorrect).toBeNull();
    session.revealAnswer();
    expect(session.pickedCorrect).toBe(true);
    session.cancelQuestion();
    session.openQuestion(0, 0);
    expect(session.pickOptions([2, 0])).toBe(true);
    expect(session.reveal).toBe(true);
    expect(session.pickedOptions).toEqual([0, 2]);
    expect(session.pickedCorrect).toBe(true);
    expect(session.pickOptions([0, 3])).toBe(false);
    const state = session.toState();
    expect(state.pickedOptions).toEqual([0, 2]);
    const reloaded = GameSession.fromState(state);
    expect(reloaded?.reveal).toBe(true);
    expect(reloaded?.pickedOptions).toEqual([0, 2]);
    expect(reloaded?.pickedCorrect).toBe(true);
    // Older saves without pickedOptions still load.
    delete state.pickedOptions;
    expect(GameSession.fromState(state)?.pickedOptions).toEqual([]);
    // A wrong subset is graded false.
    const wrong = GameSession.create(quiz, ["A", "B"]);
    wrong.openQuestion(0, 0);
    wrong.pickOptions([0]);
    expect(wrong.pickedCorrect).toBe(false);
  });

  test("empty multi sets are rejected and an unselected reveal has no verdict", () => {
    const session = GameSession.create(multiQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    expect(session.pickOptions([])).toBe(false);
    expect(session.reveal).toBe(false);
    expect(session.pickedOptions).toEqual([]);
    session.revealAnswer();
    expect(session.pickedCorrect).toBeNull();
  });

  test("checkpoint restore rejects the whole pickedOptions set on an invalid or duplicate entry", () => {
    const session = GameSession.create(multiQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.toggleOption(0);
    session.revealAnswer();
    const state = session.toState();
    expect(GameSession.fromState({ ...state, pickedOptions: [2, 0] })?.pickedOptions).toEqual([
      0, 2,
    ]);
    for (const bad of [
      [0, 0],
      [0, 3],
      [-1, 0],
      [0, 0.5],
      [0, "1"],
      [0, null],
    ]) {
      const restored = GameSession.fromState({ ...state, pickedOptions: bad });
      expect(restored?.pickedOptions, JSON.stringify(bad)).toEqual([]);
      expect(restored?.pickedCorrect, JSON.stringify(bad)).toBeNull();
    }
  });

  test("session view sends pickedOptions while open and reveals correctOptions only after reveal", () => {
    const session = GameSession.create(multiQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.toggleOption(2);
    const before = createSessionView(
      session,
      1,
      "dark",
      "",
      0.6,
      false,
      "",
      "",
      "",
      null,
      0.96,
      1,
      1,
      "en",
    );
    expect(isSessionView(before)).toBe(true);
    expect(before.reveal).toBe(false);
    expect(before.pickedOptions).toEqual([2]);
    expect(JSON.stringify(before)).not.toContain("correct");
    expect(JSON.stringify(before)).not.toContain("answerText");
    session.revealAnswer();
    const after = createSessionView(
      session,
      2,
      "dark",
      "",
      0.6,
      false,
      "",
      "",
      "",
      null,
      0.96,
      1,
      1,
      "en",
    );
    expect(isSessionView(after)).toBe(true);
    if (!after.reveal) throw new Error("expected reveal");
    expect(after.correctOptions).toEqual([0, 2]);
    expect(after.pickedOptions).toEqual([2]);
    expect(after.correctOption).toBeNull();
    expect(after.answerText).toBe("A. a; C. c");
  });
});
