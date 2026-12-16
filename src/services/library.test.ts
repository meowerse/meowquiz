import { describe, expect, test } from "bun:test";
import { assertSafePath } from "../contracts/storage";
import { createBlankQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { DEFAULT_SETTINGS } from "../core/settings";
import { isQuizId } from "../core/ids";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";
import { clearSession, loadWorkspace, saveSession, saveSettings } from "./persistence";

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

function quizWithImage(title: string) {
  const quiz = createBlankQuiz(title);
  const theme = quiz.themes[0];
  if (!theme) throw new Error("нет темы");
  theme.questions[0] = { type: "text", text: "[[img:pic.webp]]", answer: "Да" };
  return quiz;
}

describe("path guard", () => {
  test("rejects traversal, absolute and empty paths", () => {
    expect(() => assertSafePath("../x")).toThrow();
    expect(() => assertSafePath("/etc/passwd")).toThrow();
    expect(() => assertSafePath("C:/Windows/x")).toThrow();
    expect(() => assertSafePath("")).toThrow();
    expect(() => assertSafePath("quizzes/../x.json")).toThrow();
    expect(assertSafePath("quizzes\\demo.json")).toBe("quizzes/demo.json");
  });
});

async function withSession() {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const first = await library.save(quizWithImage("Игра"));
  await storage.writeBytesAtomic(`media/${first.id}/pic.webp`, bytes(1, 2, 3));
  await saveSession(storage, GameSession.create(first.quiz, ["A", "B"]));
  return { storage, library, first };
}

describe("quiz library", () => {
  test("first launch seeds one playable demo", async () => {
    const library = new QuizLibrary(new MemoryStorage());
    const first = await library.ensureDemo();
    await library.ensureDemo();
    expect(first).toHaveLength(1);
    const list = await library.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.playable).toBe(true);
    const loaded = await library.load(list[0]?.id ?? "");
    expect(loaded?.title).toBe("Демо-набор");
  });

  test("saves drafts with fresh immutable random ids, keeps them visible and marks them not playable", async () => {
    const library = new QuizLibrary(new MemoryStorage());
    const saved = await library.save(quizWithImage("Черновик"));
    expect(saved.id).toMatch(/^q[0-9a-f]{32}$/);
    expect(isQuizId(saved.id)).toBe(true);
    const list = await library.list();
    expect(list[0]).toMatchObject({ id: saved.id, playable: false });
    expect(list[0]?.errors.length).toBeGreaterThan(0);
  });

  test("same and similar titles get distinct immutable ids without changing titles", async () => {
    const library = new QuizLibrary(new MemoryStorage());
    const first = await library.save(quizWithImage("Тест"));
    const second = await library.save(quizWithImage("Тест"));
    expect(first.quiz.title).toBe("Тест");
    expect(second.quiz.title).toBe("Тест");
    expect(first.id).not.toBe(second.id);
    expect(isQuizId(second.id)).toBe(true);
    expect(await library.list()).toHaveLength(2);
  });

  test("a long title still gets a distinct id and keeps its title", async () => {
    const library = new QuizLibrary(new MemoryStorage());
    const longTitle = "ж".repeat(80);
    const first = await library.save(quizWithImage(longTitle));
    const second = await library.save(quizWithImage(longTitle));
    expect(second.id).not.toBe(first.id);
    expect(second.id.length).toBeLessThanOrEqual(80);
    expect(second.quiz.title).toBe(longTitle);
    const third = await library.save(quizWithImage(longTitle));
    expect(third.id).not.toBe(first.id);
    expect(third.id).not.toBe(second.id);
    expect(await library.list()).toHaveLength(3);
  });

  test("renaming keeps the same file id and media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const first = await library.save(quizWithImage("Старый"));
    await storage.writeBytesAtomic(`media/${first.id}/pic.webp`, bytes(1, 2, 3));
    const renamed = await library.save({ ...first.quiz, title: "Новый" }, first.id);
    expect(renamed.id).toBe(first.id);
    expect(renamed.quiz.title).toBe("Новый");
    expect(await storage.readBytes(`media/${renamed.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
    expect(await storage.readText(`quizzes/${first.id}.json`)).toContain('"title":"Новый"');
    expect((await library.list()).map((quiz) => quiz.id)).toEqual([first.id]);
  });

  test("draft media follows a new same-title quiz without touching the existing quiz", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const existing = await library.save(quizWithImage("Новый"));
    await storage.writeBytesAtomic(`media/${existing.id}/existing.webp`, bytes(1));
    await storage.writeBytesAtomic("media/draft-x/pic.webp", bytes(9));
    const saved = await library.save(quizWithImage("Новый"), "", "draft-x");
    expect(saved.id).not.toBe(existing.id);
    expect(isQuizId(saved.id)).toBe(true);
    expect(await storage.readBytes(`media/${saved.id}/pic.webp`)).toEqual(bytes(9));
    expect(await storage.readBytes("media/draft-x/pic.webp")).toBeNull();
    expect(await storage.readBytes(`media/${existing.id}/existing.webp`)).toEqual(bytes(1));
  });

  test("saving a new draft never deletes media it does not own", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const existing = await library.save(quizWithImage("Новый"));
    await storage.writeBytesAtomic(`media/${existing.id}/existing.webp`, bytes(3));
    const saved = await library.save(quizWithImage("Новый"));
    expect(saved.id).not.toBe(existing.id);
    expect(await storage.readBytes(`media/${existing.id}/existing.webp`)).toEqual(bytes(3));
  });

  test("renaming title case never touches another quiz or its media", async () => {
    const storage = new MemoryStorage();
    const lib = new QuizLibrary(storage);
    const first = await lib.save(quizWithImage("quiz"));
    const second = await lib.save(quizWithImage("Quiz"));
    expect(second.id).not.toBe(first.id);
    await storage.writeBytesAtomic(`media/${first.id}/pic.webp`, bytes(1));
    await storage.writeBytesAtomic(`media/${second.id}/pic.webp`, bytes(2));
    const renamed = await lib.save({ ...second.quiz, title: "QUIZ" }, second.id);
    expect(renamed.id).toBe(second.id);
    expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toEqual(bytes(1));
    expect(await storage.readBytes(`media/${second.id}/pic.webp`)).toEqual(bytes(2));
    expect(await lib.list()).toHaveLength(2);
  });

  test("title case edits keep one quiz file and its media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const first = await library.save(quizWithImage("Тест"));
    await storage.writeBytesAtomic(`media/${first.id}/pic.webp`, bytes(7));
    const renamed = await library.save({ ...first.quiz, title: "тест" }, first.id);
    expect(renamed.id).toBe(first.id);
    expect(await library.list()).toHaveLength(1);
    expect(await storage.readBytes(`media/${renamed.id}/pic.webp`)).toEqual(bytes(7));
    expect((await library.load(first.id))?.title).toBe("тест");
  });

  test("duplicate gets a new random id and copies the quiz and its media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const original = await library.save(quizWithImage("Копия"));
    await storage.writeBytesAtomic(`media/${original.id}/pic.webp`, bytes(4, 5));
    const copyId = await library.duplicate(original.id);
    expect(copyId).not.toBe(original.id);
    expect(isQuizId(copyId)).toBe(true);
    expect(await storage.readBytes(`media/${copyId}/pic.webp`)).toEqual(bytes(4, 5));
    const list = await library.list();
    expect(list).toHaveLength(2);
    expect(list.find((quiz) => quiz.id === copyId)?.title).toBe("Копия (копия)");
  });

  test("removing an image token prunes orphan media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const quiz = quizWithImage("Прунинг");
    const theme = quiz.themes[0];
    if (!theme) throw new Error("нет темы");
    theme.questions[0] = { type: "text", text: "Фото [[img:pic.webp]]", answer: "Да" };
    const saved = await library.save(quiz);
    await storage.writeBytesAtomic(`media/${saved.id}/pic.webp`, bytes(1));
    const cleaned = {
      ...saved.quiz,
      themes: saved.quiz.themes.map((item, index) =>
        index === 0
          ? {
              ...item,
              questions: item.questions.map((question, qIndex) =>
                qIndex === 0 ? { type: "text" as const, text: "Без фото", answer: "Да" } : question,
              ),
            }
          : item,
      ),
    };
    await library.save(cleaned, saved.id);
    expect(await storage.readBytes(`media/${saved.id}/pic.webp`)).toBeNull();
  });

  test("delete removes the quiz and its media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const saved = await library.save(quizWithImage("Удалить"));
    await storage.writeBytesAtomic(`media/${saved.id}/pic.webp`, bytes(1));
    await library.remove(saved.id);
    expect(await library.list()).toEqual([]);
    expect(await storage.readBytes(`media/${saved.id}/pic.webp`)).toBeNull();
  });

  test("corrupt JSON is skipped but never overwritten", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    await storage.writeTextAtomic("quizzes/broken.json", "{not json");
    expect(await library.list()).toEqual([]);
    expect(await storage.readText("quizzes/broken.json")).toBe("{not json");
  });
});

describe("workspace persistence", () => {
  test("settings round-trip with defaults for missing fields", async () => {
    const storage = new MemoryStorage();
    expect(await loadWorkspace(storage)).toEqual({
      settings: DEFAULT_SETTINGS,
      session: null,
      stamps: { settings: 0, session: 0 },
    });
    await saveSettings(storage, { ...DEFAULT_SETTINGS, themeMode: "light", teamCount: 4 });
    const workspace = await loadWorkspace(storage);
    expect(workspace.settings.themeMode).toBe("light");
    expect(workspace.settings.teamCount).toBe(4);
  });

  test("an active session resumes with scores and board state", async () => {
    const storage = new MemoryStorage();
    const quiz = await new QuizLibrary(storage).save(quizWithImage("Сессия"));
    const session = GameSession.create(quiz.quiz, ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    await saveSession(storage, session);

    const workspace = await loadWorkspace(storage);
    expect(workspace.session).not.toBeNull();
    expect(workspace.session?.answeredCount).toBe(1);
    expect(workspace.session?.teams[0]?.score).toBe(100);

    await clearSession(storage);
    expect((await loadWorkspace(storage)).session).toBeNull();
  });

  describe("saved session media", () => {
    test("a failed same-title copy cannot remove an existing game image", async () => {
      const { storage, library, first } = await withSession();
      await library.remove(first.id);
      await storage.writeBytesAtomic("media/draft-copy/pic.webp", bytes(9));
      storage.writeTextAtomic = async () => {
        throw new Error("disk full");
      };
      await expect(library.save(first.quiz, "", "draft-copy")).rejects.toThrow("disk full");
      expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
    });

    test("saving an orphan as a new text quiz keeps the original game media", async () => {
      const { storage, library, first } = await withSession();
      await library.remove(first.id);
      const copy = await library.save(createBlankQuiz("Recovered"), "", first.id);
      expect(copy.id).not.toBe(first.id);
      expect((await loadWorkspace(storage)).session?.quiz.id).toBe(first.id);
      expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
    });

    test("renaming the quiz keeps its id, moves no media and redirects the saved game", async () => {
      const { storage, library, first } = await withSession();
      const renamed = await library.save({ ...first.quiz, title: "Игра 2" }, first.id);
      expect(renamed.id).toBe(first.id);
      const session = (await loadWorkspace(storage)).session;
      expect(session?.quiz.id).toBe(first.id);
      expect(session?.quiz.title).toBe("Игра");
      expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
    });

    test("an image the edited quiz dropped survives while a game needs it", async () => {
      const { storage, library, first } = await withSession();
      const edited = createBlankQuiz("Игра");
      await library.save(edited, first.id);
      expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
      // No saved game: the same edit prunes the orphan as before.
      await clearSession(storage);
      await library.save(edited, first.id);
      expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toBeNull();
    });

    test("deleting the quiz keeps only the images its saved game uses", async () => {
      const { storage, library, first } = await withSession();
      await storage.writeBytesAtomic(`media/${first.id}/orphan.webp`, bytes(9));
      await library.remove(first.id);
      expect(await storage.readBytes(`media/${first.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
      expect(await storage.readBytes(`media/${first.id}/orphan.webp`)).toBeNull();
      expect((await loadWorkspace(storage)).session).not.toBeNull();
    });

    test("deleting an unrelated quiz still removes all its media", async () => {
      const { storage, library } = await withSession();
      const other = await library.save(quizWithImage("Другой"));
      await storage.writeBytesAtomic(`media/${other.id}/pic.webp`, bytes(7));
      await library.remove(other.id);
      expect(await storage.list(`media/${other.id}`)).toEqual([]);
    });
  });
});

test("a legacy id migration cannot resurrect a session deleted after the redirect read", async () => {
  const storage = new MemoryStorage();
  const encoder = new TextEncoder();
  storage.files.set(
    "quizzes/legacy.json",
    encoder.encode(
      JSON.stringify({
        schema: 2,
        title: "Legacy",
        version: "1.0.0",
        themes: [
          {
            name: "Theme",
            questions: [{ type: "text", text: "Q", answer: "A" }],
          },
        ],
      }),
    ),
  );
  const legacy = await new QuizLibrary(storage).load("legacy");
  if (!legacy) throw new Error("missing legacy");
  await saveSession(storage, GameSession.create(legacy, ["A", "B"]));
  const racing = Object.create(storage) as MemoryStorage;
  racing.writeTextIfNewer = async (...args) => {
    await clearSession(storage);
    return storage.writeTextIfNewer(...args);
  };
  const saved = await new QuizLibrary(racing).save({ ...legacy, title: "Renamed" }, "legacy");
  expect(saved.id).not.toBe("legacy");
  expect(await loadWorkspace(storage)).toMatchObject({ session: null });
  expect(JSON.parse((await storage.readText("session.json")) ?? "null").deleted).toBe(true);
});
