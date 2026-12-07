import { describe, expect, test } from "bun:test";
import { parseQuiz, validateStructure } from "../core/quiz";
import { QuizLibrary } from "./library";
import { importLegacyQuiz, migrateLegacyData, parseLegacyQuiz } from "./legacy";
import { MemoryStorage } from "./memory";

const encoder = new TextEncoder();

class FlakyStorage extends MemoryStorage {
  failMedia = true;

  override async writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
    if (this.failMedia && path.startsWith("media/_con/")) throw new Error("disk full");
    await super.writeBytesAtomic(path, bytes);
  }
}

function put(storage: MemoryStorage, path: string, value: unknown): void {
  storage.files.set(
    path,
    encoder.encode(typeof value === "string" ? value : JSON.stringify(value)),
  );
}

function readJson(storage: MemoryStorage, path: string): Record<string, unknown> {
  const bytes = storage.files.get(path);
  expect(bytes).toBeDefined();
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

const LEGACY_ARRAY = [
  "1.0.0",
  [
    "История",
    { type: 0, text: "Первый вопрос", answer: "Первый ответ" },
    { type: 1, text: "Второй вопрос", answer: ["A", "B", "C", "D"], correct: 2 },
  ],
];

const LEGACY_DICT = {
  title: "Очень старый набор",
  themes: [
    {
      name: "Тема",
      questions: [{ type: "choice", text: "Выбор?", options: ["1", "2", "3", "4"], correct: 1 }],
    },
  ],
};

describe("legacy Godot import", () => {
  test("converts flat array and dict quizzes into canonical schema 2", async () => {
    const storage = new MemoryStorage();
    put(storage, "array-quiz.json", LEGACY_ARRAY);
    put(storage, "dict-quiz.json", LEGACY_DICT);

    const report = await migrateLegacyData(storage);
    expect(report.imported).toEqual(["array-quiz", "dict-quiz"]);
    expect(report.archived).toEqual([
      "_legacy_backup/array-quiz.json",
      "_legacy_backup/dict-quiz.json",
    ]);
    expect(storage.files.has("array-quiz.json")).toBe(false);
    expect(storage.files.has("_legacy_backup/array-quiz.json")).toBe(true);

    const array = readJson(storage, "quizzes/array-quiz.json");
    expect(array.schema).toBe(2);
    expect(array.title).toBe("array-quiz");
    expect(array.version).toBe("1.0.0");
    const themes = array.themes as Array<{
      name: string;
      questions: Array<Record<string, unknown>>;
    }>;
    expect(themes[0]?.name).toBe("История");
    expect(themes[0]?.questions[0]).toEqual({
      type: "text",
      text: "Первый вопрос",
      answer: "Первый ответ",
    });
    expect(themes[0]?.questions[1]).toEqual({
      type: "choice",
      text: "Второй вопрос",
      options: ["A", "B", "C", "D"],
      correct: 2,
    });

    const dict = readJson(storage, "quizzes/dict-quiz.json");
    expect(dict.title).toBe("Очень старый набор");
    expect((dict.themes as Array<{ questions: unknown[] }>)[0]?.questions[0]).toEqual({
      type: "choice",
      text: "Выбор?",
      options: ["1", "2", "3", "4"],
      correct: 1,
    });

    // Rewritten files are compact, sorted and read back as valid quizzes.
    const text = new TextDecoder().decode(storage.files.get("quizzes/array-quiz.json"));
    expect(text).not.toContain("\n");
    expect(validateStructure(parseQuiz(JSON.parse(text), "array-quiz"))).toEqual([]);

    // Idempotent: a second run has nothing left to import or rewrite.
    const again = await migrateLegacyData(storage);
    expect(again.imported).toEqual([]);
    expect(again.rewritten).toEqual([]);
  });

  test("compacts legacy and pretty files already inside quizzes/", async () => {
    const storage = new MemoryStorage();
    storage.files.set(
      "quizzes/pretty.json",
      encoder.encode(
        JSON.stringify(
          {
            schema: 2,
            title: "Красивый",
            version: "1.0.0",
            themes: [
              {
                name: "Тема",
                questions: [{ type: "text", text: "Вопрос", answer: "Ответ" }],
              },
            ],
          },
          null,
          2,
        ),
      ),
    );
    put(storage, "quizzes/legacy.json", LEGACY_DICT);
    put(storage, "quizzes/broken.json", "{oops");

    const report = await migrateLegacyData(storage);
    expect(report.rewritten).toEqual(["legacy", "pretty"]);
    expect(report.imported).toEqual([]);
    const pretty = readJson(storage, "quizzes/pretty.json");
    expect(pretty.title).toBe("Красивый");
    expect(pretty.schema).toBe(2);
    const legacy = readJson(storage, "quizzes/legacy.json");
    expect(
      (legacy.themes as Array<{ questions: Array<{ type: string }> }>)[0]?.questions[0]?.type,
    ).toBe("choice");
    expect(storage.files.get("quizzes/broken.json")).toEqual(encoder.encode("{oops"));
  });

  test("copies media before writing so a failed copy can be retried", async () => {
    const storage = new FlakyStorage();
    put(storage, "con.json", LEGACY_DICT);
    storage.files.set("media/con/pic.webp", new Uint8Array([7]));

    const first = await migrateLegacyData(storage);
    expect(first.imported).toEqual([]);
    expect(storage.files.has("quizzes/_con.json")).toBe(false);
    expect(storage.files.has("con.json")).toBe(true);

    storage.failMedia = false;
    const second = await migrateLegacyData(storage);
    expect(second.imported).toEqual(["_con"]);
    expect(second.mediaCopied).toEqual(["_con"]);
    expect(storage.files.get("media/_con/pic.webp")).toEqual(new Uint8Array([7]));
    expect(storage.files.has("_legacy_backup/con.json")).toBe(true);
  });

  test("rewriting a sanitised filename also moves its media folder", async () => {
    const storage = new MemoryStorage();
    storage.files.set(
      "quizzes/con.json",
      encoder.encode(
        JSON.stringify(
          {
            schema: 2,
            title: "Con",
            version: "1.0.0",
            themes: [
              {
                name: "Тема",
                questions: [{ type: "text", text: "Вопрос", answer: "Ответ" }],
              },
            ],
          },
          null,
          2,
        ),
      ),
    );
    storage.files.set("media/con/pic.webp", new Uint8Array([9, 9]));

    const report = await migrateLegacyData(storage);
    expect(report.rewritten).toEqual(["con"]);
    expect(report.mediaCopied).toEqual(["_con"]);
    expect(storage.files.get("media/_con/pic.webp")).toEqual(new Uint8Array([9, 9]));
    expect(storage.files.get("media/con/pic.webp")).toEqual(new Uint8Array([9, 9]));
    expect(readJson(storage, "quizzes/con.json").title).toBe("Con");
  });

  test("keeps media next to a schema-2 flat quiz and preserves inline tokens", async () => {
    const storage = new MemoryStorage();
    put(storage, "media-quiz.json", {
      schema: 2,
      title: "С картинкой",
      version: "1.0.0",
      themes: [
        {
          name: "Медиа",
          questions: [{ type: "text", text: "Фото [[img:abc123.webp|m]]", answer: "Да" }],
        },
      ],
    });
    storage.files.set("media/media-quiz/abc123.webp", new Uint8Array([1, 2, 3, 4]));

    const report = await migrateLegacyData(storage);
    expect(report.imported).toEqual(["media-quiz"]);
    expect(report.mediaCopied).toEqual([]);
    expect(storage.files.get("media/media-quiz/abc123.webp")).toEqual(new Uint8Array([1, 2, 3, 4]));
    const quiz = readJson(storage, "quizzes/media-quiz.json");
    const question = (quiz.themes as Array<{ questions: Array<{ text: string }> }>)[0]
      ?.questions[0];
    expect(question?.text).toBe("Фото [[img:abc123.webp|m]]");
  });

  test("migrates legacy settings and archives the extension-less file", async () => {
    const storage = new MemoryStorage();
    put(storage, "settings", {
      color: { r: 0.1, g: 0.2, b: 0.3 },
      accent: "3ddc97ff",
      presenter_screen: 2,
      presenter_fullscreen: true,
      team_count: 4,
      theme_mode: "light",
    });

    const report = await migrateLegacyData(storage);
    expect(report.settings).toBe(true);
    expect(report.archived).toContain("_legacy_backup/settings");
    const settings = readJson(storage, "settings.json");
    expect(settings).toMatchObject({
      backgroundColor: "#1a334d",
      accentColor: "#3ddc97",
      presenterMonitor: 2,
      presenterFullscreen: true,
      teamCount: 4,
      themeMode: "light",
    });
  });

  test("never overwrites newer quizzes, never touches corrupt or invalid files", async () => {
    const storage = new MemoryStorage();
    put(storage, "quizzes/existing.json", { schema: 2, title: "Новый", version: "1.0.0" });
    put(storage, "existing.json", LEGACY_DICT);
    put(storage, "broken.json", "{not json");
    put(storage, "empty.json", { title: "Пусто", themes: [] });

    const report = await migrateLegacyData(storage);
    expect(report.imported).toEqual([]);
    expect(report.skipped).toEqual(["broken.json", "empty.json", "existing.json"]);
    expect(readJson(storage, "quizzes/existing.json").title).toBe("Новый");
    // The flat source is left in place when the target already exists.
    expect(storage.files.has("existing.json")).toBe(true);
    expect(storage.files.has("broken.json")).toBe(true);
    expect(storage.files.has("empty.json")).toBe(true);
  });

  test("imports a single old JSON from the editor", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const imported = await importLegacyQuiz(library, JSON.stringify(LEGACY_ARRAY), "archive.json");
    expect(imported.title).toBe("archive");
    const list = await library.list();
    expect(list.map((quiz) => quiz.id)).toEqual(["archive"]);
    expect(list[0]?.playable).toBe(true);

    await expect(
      importLegacyQuiz(
        library,
        JSON.stringify({
          title: "С фото",
          themes: [
            {
              name: "Тема",
              questions: [{ type: 0, text: "[[img:x.webp]]", answer: "Да" }],
            },
          ],
        }),
        "photo.json",
      ),
    ).rejects.toThrow("есть картинки");
    await expect(importLegacyQuiz(library, "{bad", "bad.json")).rejects.toThrow("корректным JSON");
  });

  test("parseLegacyQuiz rejects an invalid structure instead of importing it", () => {
    expect(() => parseLegacyQuiz('{"title":"x","themes":[]}', "x.json")).toThrow(
      "не прошёл проверку",
    );
  });
});
