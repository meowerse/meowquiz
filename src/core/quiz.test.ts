import { describe, expect, test } from "bun:test";
import legacyArray from "../../fixtures/legacy-array.json";
import schema2 from "../../fixtures/schema2-media.json";
import type { PlayableQuestion, Quiz, Theme } from "../contracts/quiz";
import { toAudienceQuiz } from "../contracts/session";
import { makeId, safeId } from "./ids";
import {
  createBlankQuiz,
  createDemoQuiz,
  isPlayable,
  parseQuestion,
  parseQuiz,
  questionAt,
  serializeQuiz,
  serializeQuizText,
  summaryText,
  validateQuiz,
  validateStructure,
} from "./quiz";
import { hasMeaningfulContent } from "./rich-text";

function themeAt(quiz: Quiz, index: number): Theme {
  const theme = quiz.themes[index];
  if (!theme) throw new Error(`нет темы ${index}`);
  return theme;
}

function questionAtOrThrow(
  quiz: Quiz,
  themeIndex: number,
  questionIndex: number,
): PlayableQuestion {
  const question = questionAt(quiz, themeIndex, questionIndex);
  if (!question) throw new Error("нет вопроса");
  return question;
}

describe("schema 2 parsing", () => {
  test("reads the Godot fixture and drops the runtime id from the wire", () => {
    const quiz = parseQuiz(schema2, "media-demo");
    expect(quiz.title).toContain("Демо");
    expect(quiz.themes).toHaveLength(1);
    const text = questionAtOrThrow(quiz, 0, 0);
    expect(text.type).toBe("text");
    if (text.type !== "text") throw new Error("ожидался текстовый вопрос");
    expect(text.answer).toContain("I");
    const wire = serializeQuiz(quiz);
    expect("id" in wire).toBe(false);
    const wireQuestion = wire.themes[0]?.questions[0];
    expect(wireQuestion?.type).toBe("text");
    expect(wireQuestion && "options" in wireQuestion).toBe(false);
  });

  test("round-trips host notes and never leaks them to the audience", () => {
    const quiz = parseQuiz(
      {
        schema: 2,
        title: "Заметки",
        version: "1.0.0",
        themes: [
          {
            name: "Тема",
            questions: [
              { type: "text", text: "Вопрос", answer: "Ответ", notes: "подсказка ведущему" },
            ],
          },
        ],
      },
      "notes",
    );
    const question = questionAtOrThrow(quiz, 0, 0);
    expect(question.notes).toBe("подсказка ведущему");
    const wire = serializeQuiz(quiz);
    expect(wire.themes[0]?.questions[0]?.notes).toBe("подсказка ведущему");
    expect(JSON.stringify(toAudienceQuiz(quiz))).not.toContain("подсказка ведущему");
    expect(serializeQuizText(quiz)).toContain("notes");
  });

  test("maps choice `correct` to `correctIndex` and back", () => {
    const quiz = parseQuiz(schema2, "media-demo");
    const choice = questionAtOrThrow(quiz, 0, 1);
    expect(choice.type).toBe("choice");
    if (choice.type !== "choice") throw new Error("ожидался выбор");
    expect(choice.correctIndex).toBe(0);
    expect(choice.options).toHaveLength(4);
    const wire = serializeQuiz(quiz).themes[0]?.questions[1];
    expect(wire).toMatchObject({ type: "choice", correct: 0 });
  });

  test("parses the legacy array quiz with question pairs", () => {
    const quiz = parseQuiz(legacyArray, "legacy");
    expect(quiz.version).toBe("1.0.0");
    expect(quiz.themes).toHaveLength(5);
    expect(themeAt(quiz, 0).questions).toHaveLength(5);
    const first = questionAtOrThrow(quiz, 0, 0);
    expect(first.type).toBe("text");
    expect(first.type === "text" ? first.answer : "").toBeTruthy();
  });

  test("parses numeric legacy types and options stored in answer", () => {
    expect(parseQuestion({ type: 1, text: "q", answer: ["a", "b"], correct: 1 })).toMatchObject({
      type: "choice",
      correctIndex: 1,
    });
    expect(parseQuestion(["q", "a"])).toMatchObject({ type: "text", answer: "a" });
    expect(parseQuestion({ type: 0, text: "q", answer: "a" })).toMatchObject({ type: "text" });
    expect(parseQuestion("nope")).toBeNull();
  });
});

describe("validation", () => {
  test("the demo set is playable", () => {
    const demo = createDemoQuiz();
    expect(validateQuiz(demo)).toEqual([]);
    expect(isPlayable(demo)).toBe(true);
  });

  test("a blank draft is structurally saveable but not playable", () => {
    const draft = createBlankQuiz("Черновик");
    expect(validateStructure(draft)).toEqual([]);
    expect(validateQuiz(draft).length).toBeGreaterThan(0);
    expect(isPlayable(draft)).toBe(false);
  });

  test("duplicate themes, empty answers and bad correct indexes are reported", () => {
    const quiz = createDemoQuiz();
    const theme = themeAt(quiz, 1);
    theme.name = themeAt(quiz, 0).name;
    const textIndex = theme.questions.findIndex((question) => question.type === "text");
    const text = questionAtOrThrow(quiz, 1, textIndex);
    if (text.type === "text") text.answer = "   ";
    const choiceIndex = theme.questions.findIndex((question) => question.type === "choice");
    const choice = questionAtOrThrow(quiz, 1, choiceIndex);
    if (choice.type === "choice") choice.correctIndex = 99;
    const errors = validateQuiz(quiz).join("\n");
    expect(errors).toContain("уже используется");
    expect(errors).toContain("нет ответа");
    expect(errors).toContain("не выбран правильный вариант");
  });

  test("invisible characters never count as content", () => {
    expect(hasMeaningfulContent("\u200b\u200d\ufeff")).toBe(false);
    const quiz = createDemoQuiz();
    quiz.title = "\u200b";
    expect(validateQuiz(quiz).join("\n")).toContain("название");
  });
});

describe("ids and serialization", () => {
  test("strips forbidden characters, reserved names and caps length", () => {
    expect(safeId("a:b/c?d*e")).toBe("a b c d e");
    expect(safeId("  Игра.json  ")).toBe("Игра");
    expect(safeId("CON")).toBe("_CON");
    expect(safeId("\u200b")).toBe("набор");
    expect(safeId("x".repeat(120)).length).toBeLessThanOrEqual(80);
    expect(makeId("Мой набор")).toBe("Мой набор");
  });

  test("serialization is deterministic and compact", () => {
    const quiz = createDemoQuiz();
    const first = serializeQuizText(quiz);
    const second = serializeQuizText(quiz);
    expect(first).toBe(second);
    expect(first.startsWith("{")).toBe(true);
    expect(first).not.toContain("\n");
    expect(JSON.parse(first)).toMatchObject({ schema: 2, title: quiz.title });
  });

  test("summary uses Russian plurals", () => {
    expect(summaryText(createDemoQuiz())).toBe("5 тем · 25 вопросов");
  });
});
