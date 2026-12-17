import { describe, expect, test } from "bun:test";
import options from "../../fixtures/options-2-6.json";
import { parseQuiz, serializeQuizText, validateQuiz } from "../core/quiz";
import { exportQuizBundle, godotCannotPlay, importQuizBundle } from "./bundles";
import { QuizLibrary } from "./library";
import { parseLegacyQuiz } from "./legacy";
import { MemoryStorage } from "./memory";

describe("2-6 option quizzes keep loading everywhere (no schema bump)", () => {
  test("the fixture is schema 2, valid and byte-stable", () => {
    const quiz = parseQuiz(options, "o");
    expect(quiz.schema).toBe(2);
    expect(validateQuiz(quiz)).toEqual([]);
    expect(JSON.parse(serializeQuizText(quiz))).toEqual(options);
  });

  test("the Godot export warning fires for schema-2 choice questions with other than 4 options", () => {
    expect(godotCannotPlay(parseQuiz(options, "o"))).toBe(true);
    const four = parseQuiz(options, "o");
    const first = four.themes[0];
    if (first) first.questions = first.questions.slice(2, 3);
    expect(godotCannotPlay(four)).toBe(false);
  });

  test("library save/load, .justquiz export/import and Godot legacy shape keep every option", async () => {
    const source = new MemoryStorage();
    const saved = await new QuizLibrary(source).save(parseQuiz(options, "o"));
    const loaded = await new QuizLibrary(source).load(saved.id);
    expect(loaded && serializeQuizText(loaded)).toBe(serializeQuizText(parseQuiz(options, "o")));

    const bundle = await exportQuizBundle(source, saved.quiz, saved.id);
    const target = new MemoryStorage();
    const imported = await importQuizBundle(target, new QuizLibrary(target), bundle.bytes);
    expect(serializeQuizText(imported.quiz)).toBe(serializeQuizText(parseQuiz(options, "o")));

    const godot = {
      title: "G",
      themes: [
        {
          name: "T",
          questions: [{ type: 1, text: "q", answer: ["1", "2", "3", "4", "5", "6"], correct: 5 }],
        },
      ],
    };
    const q = parseLegacyQuiz(JSON.stringify(godot), "g.json").themes[0]?.questions[0];
    expect(q?.type === "choice" && q.options.length).toBe(6);
  });
});
