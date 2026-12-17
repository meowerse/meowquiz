import { describe, expect, test } from "bun:test";
import { unzipSync } from "fflate";
import type { Quiz } from "../contracts/quiz";
import { parseQuiz, serializeQuizText, validateQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { exportBackup, restoreBackup } from "./backup";
import { exportQuizBundle, godotCannotPlay, importQuizBundle } from "./bundles";
import { parseLegacyQuiz } from "./legacy";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";
import { readSavedSession, saveSession } from "./persistence";

const multiDoc = (): Quiz =>
  parseQuiz(
    {
      schema: 3,
      title: "Несколько верных",
      version: "1",
      themes: [
        {
          name: "Тема",
          questions: [
            {
              type: "multi",
              text: "Выберите два",
              options: ["Альфа", "Бета", "Гамма"],
              correct: [0, 2],
              notes: "Только ведущему",
            },
          ],
        },
      ],
    },
    "multi",
  );

describe("multiple-correct across library, .justquiz, legacy and backup", () => {
  test("library saves and lists the same schema-3 document as playable and editable", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const saved = await library.save(multiDoc());
    expect(saved.quiz.schema).toBe(3);
    const list = await library.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ playable: true, readOnly: false, errors: [] });
    const loaded = await library.load(saved.id);
    expect(loaded && serializeQuizText(loaded)).toBe(serializeQuizText(multiDoc()));
    expect(loaded && validateQuiz(loaded)).toEqual([]);
  });

  test(".justquiz export/import preserves schema 3 and multi answers, and warns Godot cannot play it", async () => {
    const source = new MemoryStorage();
    const saved = await new QuizLibrary(source).save(multiDoc());
    expect(godotCannotPlay(saved.quiz)).toBe(true);
    const bundle = await exportQuizBundle(source, saved.quiz, saved.id);
    const manifest = JSON.parse(
      new TextDecoder().decode(unzipSync(bundle.bytes)["manifest.json"]),
    ) as { schema: number };
    expect(manifest.schema).toBe(3);
    const target = new MemoryStorage();
    const imported = await importQuizBundle(target, new QuizLibrary(target), bundle.bytes);
    expect(imported.quiz.schema).toBe(3);
    expect(serializeQuizText(imported.quiz)).toBe(serializeQuizText(multiDoc()));
    expect(imported.quiz.themes[0]?.questions[0]).toMatchObject({
      type: "multi",
      correctIndexes: [0, 2],
      notes: "Только ведущему",
    });
  });

  test("godotCannotPlay warns for any schema-3 quiz and for unsupported questions", () => {
    const schema3Text = parseQuiz(
      {
        schema: 3,
        title: "Text only",
        version: "1",
        themes: [{ name: "T", questions: [{ type: "text", text: "Q", answer: "A" }] }],
      },
      "text3",
    );
    expect(godotCannotPlay(schema3Text)).toBe(true);
    const unsupported: Quiz = {
      schema: 2,
      id: "unsupported",
      title: "Unsupported",
      version: "1",
      themes: [{ name: "T", questions: [{ type: "unsupported", raw: { type: "poll" } }] }],
    };
    expect(godotCannotPlay(unsupported)).toBe(true);
  });

  test("legacy JSON import keeps a schema-3 multi quiz intact", () => {
    const wire = {
      schema: 3,
      title: "Импорт",
      version: "1",
      themes: [
        {
          name: "Тема",
          questions: [{ type: "multi", text: "Q", options: ["a", "b"], correct: [0, 1] }],
        },
      ],
    };
    const imported = parseLegacyQuiz(JSON.stringify(wire), "legacy.json");
    expect(imported.schema).toBe(3);
    expect(JSON.parse(serializeQuizText(imported))).toEqual(wire);
  });

  test("full backup round-trips the multi quiz and a saved session with its pickedOptions", async () => {
    const source = new MemoryStorage();
    const library = new QuizLibrary(source);
    const saved = await library.save(multiDoc());
    const session = GameSession.create(saved.quiz, ["A", "B"], "multi-session");
    expect(session.openQuestion(0, 0)).toBe(true);
    expect(session.toggleOption(2)).toBe(true);
    expect(session.toggleOption(0)).toBe(true);
    session.revealAnswer();
    expect(session.pickedCorrect).toBe(true);
    expect(await saveSession(source, session, 100)).toBe(true);

    const backup = await exportBackup(source);
    const target = new MemoryStorage();
    const restored = await restoreBackup(target, backup.bytes);
    expect(restored).toMatchObject({ quizzes: 1, session: true });
    const reloaded = await readSavedSession(target);
    expect(reloaded?.reveal).toBe(true);
    expect(reloaded?.pickedOptions).toEqual([0, 2]);
    expect(reloaded?.pickedCorrect).toBe(true);
    const list = await new QuizLibrary(target).list();
    expect(list[0]).toMatchObject({ title: "Несколько верных", playable: true, readOnly: false });
  });
});
