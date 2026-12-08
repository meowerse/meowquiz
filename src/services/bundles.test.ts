import { describe, expect, test } from "bun:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import type { Quiz } from "../contracts/quiz";
import { createBlankQuiz, serializeQuizText } from "../core/quiz";
import { exportQuizBundle, importQuizBundle } from "./bundles";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c,
  0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xfc, 0xff, 0x1f, 0x00,
  0x05, 0xfe, 0x02, 0xf8, 0x9f, 0x9e, 0x5e, 0x35, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

function quizWithImage(title: string): Quiz {
  const quiz = createBlankQuiz(title);
  const theme = quiz.themes[0];
  if (!theme) throw new Error("нет темы");
  theme.questions[0] = { type: "text", text: "Смотри [[img:pic.png|m]]", answer: "Да" };
  return quiz;
}

function quizWithImagesEverywhere(title: string): Quiz {
  const quiz = createBlankQuiz(title);
  const theme = quiz.themes[0];
  if (!theme) throw new Error("нет темы");
  theme.questions[0] = {
    type: "text",
    text: "До [[img:prompt.png|s]] после",
    answer: "Ответ [[img:answer.png|l]]",
  };
  theme.questions[1] = {
    type: "choice",
    text: "Выбор [[img:choice.png|m]]",
    options: ["A [[img:opt1.png|s]]", "B", "C [[img:opt2.png|m]]", "D"],
    correctIndex: 2,
  };
  return quiz;
}

describe(".justquiz bundles", () => {
  test("export and import preserve quiz and media", async () => {
    const source = new MemoryStorage();
    const sourceLibrary = new QuizLibrary(source);
    const saved = await sourceLibrary.save(quizWithImage("Бандл"));
    await source.writeBytesAtomic(`media/${saved.id}/pic.png`, PNG);

    const bundle = await exportQuizBundle(source, saved.quiz, saved.id);
    const files = unzipSync(bundle.bytes);
    expect(Object.keys(files).toSorted()).toEqual(["manifest.json", "media/pic.png", "quiz.json"]);
    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"])) as {
      format: string;
      media: string[];
    };
    expect(manifest.format).toBe("justgame.quiz");
    expect(manifest.media).toEqual(["pic.png"]);

    const target = new MemoryStorage();
    const targetLibrary = new QuizLibrary(target);
    const imported = await importQuizBundle(target, targetLibrary, bundle.bytes);
    expect(imported.quiz.title).toBe("Бандл");
    expect(await target.readBytes(`media/${imported.id}/pic.png`)).toEqual(PNG);
    expect((await targetLibrary.list())[0]?.playable).toBe(false);
  });

  test("every image position round-trips: prompt, answer, options", async () => {
    const source = new MemoryStorage();
    const sourceLibrary = new QuizLibrary(source);
    const saved = await sourceLibrary.save(quizWithImagesEverywhere("Все картинки"));
    const names = ["prompt.png", "answer.png", "choice.png", "opt1.png", "opt2.png"];
    for (const name of names) {
      await source.writeBytesAtomic(`media/${saved.id}/${name}`, PNG);
    }

    const bundle = await exportQuizBundle(source, saved.quiz, saved.id);
    const files = unzipSync(bundle.bytes);
    expect(Object.keys(files).toSorted()).toEqual(
      ["manifest.json", "quiz.json", ...names.map((name) => `media/${name}`)].toSorted(),
    );

    const target = new MemoryStorage();
    const targetLibrary = new QuizLibrary(target);
    const imported = await importQuizBundle(target, targetLibrary, bundle.bytes);
    const theme = imported.quiz.themes[0];
    if (!theme) throw new Error("нет темы");
    expect(theme.questions[0]).toMatchObject({
      type: "text",
      text: "До [[img:prompt.png|s]] после",
      answer: "Ответ [[img:answer.png|l]]",
    });
    expect(theme.questions[1]).toMatchObject({
      type: "choice",
      text: "Выбор [[img:choice.png|m]]",
      options: ["A [[img:opt1.png|s]]", "B", "C [[img:opt2.png|m]]", "D"],
      correctIndex: 2,
    });
    for (const name of names) {
      expect(await target.readBytes(`media/${imported.id}/${name}`)).toEqual(PNG);
    }
  });

  test("missing media is rejected on export", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const saved = await library.save(quizWithImage("Без картинки"));
    await expect(exportQuizBundle(storage, saved.quiz, saved.id)).rejects.toThrow("Не найдено");
  });

  test("zip-slip and unknown entries are rejected before writing", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const bad = zipSync({
      "manifest.json": strToU8(
        JSON.stringify({
          format: "justgame.quiz",
          format_version: 1,
          id: "Slip",
          media: [],
          schema: 2,
          title: "Slip",
        }),
      ),
      "quiz.json": strToU8(
        JSON.stringify({ schema: 2, title: "Slip", version: "1.0.0", themes: [] }),
      ),
      "media/../evil.png": PNG,
    });
    await expect(importQuizBundle(storage, library, bad)).rejects.toThrow("Недопустимое");
    expect(await storage.list("media")).toEqual([]);
  });

  test("a wrong manifest format is rejected", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const bad = zipSync({
      "manifest.json": strToU8(JSON.stringify({ format: "other", format_version: 1, schema: 2 })),
      "quiz.json": strToU8(
        JSON.stringify({ schema: 2, title: "Формат", version: "1.0.0", themes: [] }),
      ),
    });
    await expect(importQuizBundle(storage, library, bad)).rejects.toThrow("совместимый");
  });

  test("a failed import leaves no staged media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const quiz = quizWithImage("Битый");
    const bad = zipSync({
      "manifest.json": strToU8(
        JSON.stringify({
          format: "justgame.quiz",
          format_version: 1,
          id: "Битый",
          media: ["pic.png"],
          schema: 2,
          title: "Битый",
        }),
      ),
      "quiz.json": strToU8(
        JSON.stringify({ schema: 2, title: "Битый", version: "1.0.0", themes: [] }),
      ),
      "media/pic.png": new Uint8Array([1, 2, 3]),
    });
    await expect(importQuizBundle(storage, library, bad)).rejects.toThrow();
    expect(await storage.list("media")).toEqual([]);
    expect(quiz.title).toBe("Битый");
  });

  test("rejects an archive with too many entries before reading them", async () => {
    const entries: Record<string, Uint8Array> = {};
    for (let index = 0; index < 401; index += 1) {
      entries[`f${index}.json`] = strToU8("{}");
    }
    await expect(
      importQuizBundle(new MemoryStorage(), new QuizLibrary(new MemoryStorage()), zipSync(entries)),
    ).rejects.toThrow("слишком много файлов");
  });
});

describe("bundle image header limits", () => {
  test("rejects an image whose header declares a gigantic canvas", async () => {
    const huge = new Uint8Array(PNG);
    // IHDR width/height live at bytes 16..23; 50000 = 0x0000C350.
    huge.set([0, 0, 0xc3, 0x50, 0, 0, 0xc3, 0x50], 16);
    const quiz = quizWithImage("Огромный");
    const bad = zipSync({
      "manifest.json": strToU8(
        JSON.stringify({
          format: "justgame.quiz",
          format_version: 1,
          id: "Огромный",
          media: ["pic.png"],
          schema: 2,
          title: "Огромный",
        }),
      ),
      "quiz.json": strToU8(serializeQuizText(quiz)),
      "media/pic.png": huge,
    });
    const storage = new MemoryStorage();
    await expect(importQuizBundle(storage, new QuizLibrary(storage), bad)).rejects.toThrow(
      "не декодируется",
    );
    expect(await storage.list("media")).toEqual([]);
  });
});
