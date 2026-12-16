import { afterEach, describe, expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import { createBlankQuiz, serializeQuizText } from "../core/quiz";
import { legacyQuizRef, newQuizId, isQuizId } from "../core/ids";
import { GameSession } from "../core/session";
import { DEFAULT_SETTINGS } from "../core/settings";
import { exportQuizBundle, importQuizBundle } from "./bundles";
import { exportBackup, restoreBackup } from "./backup";
import { editorDrafts } from "./editor-drafts";
import { migrateLegacyData } from "./legacy";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";
import { loadWorkspace, saveSession } from "./persistence";
import { resolveStoredQuizId } from "./quiz-aliases";
import { parsePath, pathOf, quizRef } from "../ui/routes";

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c,
  0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xfc, 0xff, 0x1f, 0x00,
  0x05, 0xfe, 0x02, 0xf8, 0x9f, 0x9e, 0x5e, 0x35, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

function quizWith(title: string, text = "Q") {
  const quiz = createBlankQuiz(title);
  const theme = quiz.themes[0];
  if (!theme) throw new Error("missing theme");
  theme.questions[0] = { type: "text", text, answer: "A" };
  return quiz;
}

const originalLocalStorage = (globalThis as unknown as { localStorage?: unknown }).localStorage;
afterEach(() => {
  if (originalLocalStorage === undefined)
    delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  else (globalThis as unknown as { localStorage?: unknown }).localStorage = originalLocalStorage;
});

function installLocalStorage(): void {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
}

describe("immutable local quiz ids", () => {
  test("newQuizId is 128 random bits, URL-safe, unique, and used directly as the route ref", () => {
    const ids = new Set(Array.from({ length: 64 }, () => newQuizId()));
    expect(ids.size).toBe(64);
    for (const id of ids) {
      expect(id).toMatch(/^q[0-9a-f]{32}$/);
      expect(isQuizId(id)).toBe(true);
      expect(quizRef(id)).toBe(id);
      expect(parsePath(pathOf({ name: "editor", ref: quizRef(id) }))).toEqual({
        name: "editor",
        ref: id,
      });
    }
  });

  test("renaming and editing never changes the id, file, media or route ref", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const saved = await library.save(quizWith("Игра", "Первый [[img:pic.webp|m]]"));
    await storage.writeBytesAtomic(`media/${saved.id}/pic.webp`, bytes(1, 2, 3));
    const ref = quizRef(saved.id);

    const renamed = await library.save(
      {
        ...saved.quiz,
        title: "Новое название",
        themes: saved.quiz.themes.map((theme, index) =>
          index === 0 ? { ...theme, name: "Другая тема" } : theme,
        ),
      },
      saved.id,
    );
    expect(renamed.id).toBe(saved.id);
    expect(quizRef(renamed.id)).toBe(ref);
    expect(await storage.list("quizzes")).toEqual([`${saved.id}.json`]);
    expect(await storage.readBytes(`media/${saved.id}/pic.webp`)).toEqual(bytes(1, 2, 3));
    expect((await library.list())[0]?.id).toBe(saved.id);
  });

  test("same-title copies and imported bundles create new ids while preserving content", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const first = await library.save(quizWith("Одинаковый", "Текст [[img:pic.png|m]]"));
    const second = await library.save(quizWith("Одинаковый", "Текст [[img:pic.png|m]]"));
    expect(second.id).not.toBe(first.id);
    expect(second.quiz.title).toBe(first.quiz.title);
    expect(second.quiz.themes).toEqual(first.quiz.themes);

    await storage.writeBytesAtomic(`media/${first.id}/pic.png`, PNG);
    const copyId = await library.duplicate(first.id);
    expect(copyId).not.toBe(first.id);
    expect(await storage.readBytes(`media/${copyId}/pic.png`)).toEqual(PNG);

    const exported = await exportQuizBundle(storage, first.quiz, first.id);
    const manifest = JSON.parse(
      strFromU8(unzipSync(exported.bytes)["manifest.json"] ?? new Uint8Array()),
    );
    expect(manifest.id).toBe(first.id);
    const target = new MemoryStorage();
    const imported = await importQuizBundle(target, new QuizLibrary(target), exported.bytes);
    expect(imported.id).not.toBe(first.id);
    expect(isQuizId(imported.id)).toBe(true);
    expect(serializeQuizText(imported.quiz)).toBe(serializeQuizText(first.quiz));
    expect(await target.readBytes(`media/${imported.id}/pic.png`)).toEqual(PNG);
  });

  test("backup restores immutable ids, content and media", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const saved = await library.save(quizWith("Бэкап", "Вопрос [[img:pic.webp|m]]"));
    await storage.writeBytesAtomic(`media/${saved.id}/pic.webp`, bytes(7, 8));
    const renamed = await library.save({ ...saved.quiz, title: "Бэкап 2" }, saved.id);
    const archive = await exportBackup(storage);
    const target = new MemoryStorage();
    await restoreBackup(target, archive.bytes);
    const restored = await new QuizLibrary(target).list();
    expect(restored.map((quiz) => quiz.id)).toEqual([saved.id]);
    const loaded = await new QuizLibrary(target).load(saved.id);
    expect(loaded?.title).toBe("Бэкап 2");
    expect(loaded && serializeQuizText(loaded)).toBe(serializeQuizText(renamed.quiz));
    expect(await target.readBytes(`media/${saved.id}/pic.webp`)).toEqual(bytes(7, 8));
  });
});

describe("legacy ids, bookmarks, sessions and drafts", () => {
  test("migration renames to a random id, keeps media, redirects old ids/refs/settings/session/drafts", async () => {
    installLocalStorage();
    const storage = new MemoryStorage();
    const oldId = "Мой квиз";
    const legacy = quizWith("Мой квиз", "Старый вопрос [[img:pic.webp|m]]");
    await storage.writeTextAtomic(`quizzes/${oldId}.json`, serializeQuizText(legacy));
    await storage.writeBytesAtomic(`media/${oldId}/pic.webp`, bytes(1, 2));
    await storage.writeTextAtomic(
      "settings.json",
      JSON.stringify({ ...DEFAULT_SETTINGS, lastQuizId: oldId }),
    );
    const session = GameSession.create({ ...legacy, id: oldId }, ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    await saveSession(storage, session, 100);
    editorDrafts("local").put(oldId, {
      quiz: { ...legacy, id: oldId },
      revision: "old",
      savedAt: 10,
      mediaId: oldId,
    });

    const oldRef = legacyQuizRef(oldId);
    expect(quizRef(oldId)).toBe(oldRef);
    const report = await migrateLegacyData(storage, {
      mintId: (() => {
        let n = 0;
        return () => `q${(++n).toString(16).padStart(32, "0")}`;
      })(),
    });
    const newId = report.renamed[oldId] ?? "";
    expect(isQuizId(newId)).toBe(true);
    expect(report.rewritten).toEqual([oldId]);
    expect(await storage.readText(`quizzes/${oldId}.json`)).toBeNull();
    expect(await storage.readText(`quizzes/${newId}.json`)).not.toBeNull();
    expect(await storage.readBytes(`media/${newId}/pic.webp`)).toEqual(bytes(1, 2));
    expect(await storage.readBytes(`media/${oldId}/pic.webp`)).toBeNull();

    // Old ids and old FNV bookmark refs resolve to the new immutable id.
    expect(await resolveStoredQuizId(storage, oldId)).toBe(newId);
    expect(await resolveStoredQuizId(storage, oldRef)).toBe(newId);
    expect((await new QuizLibrary(storage).load(oldId))?.id).toBe(newId);
    expect(quizRef(newId)).toBe(newId);

    // Settings and saved game follow the migration.
    const workspace = await loadWorkspace(storage);
    expect(workspace.settings.lastQuizId).toBe(newId);
    expect(workspace.session?.quiz.id).toBe(newId);
    expect(workspace.session?.teams[0]?.score).toBe(100);

    // Draft key/media id/quiz id follow the migration.
    expect(editorDrafts("local").read(oldId)).toBeNull();
    const draft = editorDrafts("local").read(newId);
    expect(draft?.quiz.id).toBe(newId);
    expect(draft?.mediaId).toBe(newId);
    expect(draft?.quiz.title).toBe("Мой квиз");

    // Backup carries the alias map too so old bookmarks still resolve after restore.
    const archive = await exportBackup(storage);
    const names = Object.keys(unzipSync(archive.bytes));
    expect(names).toContain("quiz-aliases.json");
    const restored = new MemoryStorage();
    await restoreBackup(restored, archive.bytes);
    expect(await resolveStoredQuizId(restored, oldRef)).toBe(newId);
    expect((await new QuizLibrary(restored).load(oldId))?.themes[0]?.questions[0]).toMatchObject({
      text: "Старый вопрос [[img:pic.webp|m]]",
    });
  });

  test("migration leaves existing cloud uids untouched and never breaks their protocol", async () => {
    const storage = new MemoryStorage();
    const uid = `q_${"b".repeat(32)}`;
    await storage.writeTextAtomic(`quizzes/${uid}.json`, serializeQuizText(quizWith("Cloud")));
    const report = await migrateLegacyData(storage);
    expect(report.renamed).toEqual({});
    expect(await storage.readText(`quizzes/${uid}.json`)).not.toBeNull();
    expect(await storage.readText("quiz-aliases.json")).toBeNull();
    const cloud = new QuizLibrary(storage, { stableIds: true });
    expect((await cloud.list()).map((quiz) => quiz.id)).toEqual([uid]);
    const saved = await cloud.save(
      { ...((await cloud.load(uid)) ?? quizWith("Cloud")), title: "Cloud renamed" },
      uid,
    );
    expect(saved.id).toBe(uid);
  });
});
