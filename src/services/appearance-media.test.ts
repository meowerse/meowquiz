import { describe, expect, test } from "bun:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  parseStageRef,
  quizAppearance,
  withAppearance,
  type QuizAppearance,
} from "../core/appearance";
import { createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { importBackground, readStageBlob } from "./backgrounds";
import { exportBackup, restoreBackup } from "./backup";
import { exportQuizBundle, importQuizBundle } from "./bundles";
import { QuizLibrary } from "./library";
import { BACKGROUND_VIDEO, storeMediaCopy } from "./media";
import { MemoryStorage } from "./memory";
import { saveSession } from "./persistence";
import { scoped } from "./scoped-storage";

const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const clip = new File([webm], "clip.webm");
const playable = async () => 1920;
const look = (background: string): QuizAppearance => ({
  themeMode: "dark",
  backgroundColor: "",
  accentColor: "",
  focusColor: "",
  panelOpacity: 0.96,
  background,
  backgroundDim: 0.6,
});

async function savedWithBackground() {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const file = await storeMediaCopy(storage, "draft-look", new Blob([webm]), "webm");
  const quiz = withAppearance({ ...createDemoQuiz(), title: "Look" }, look(file));
  const saved = await library.save(quiz, "", "draft-look");
  return { storage, library, file, ...saved };
}

describe("quiz background media", () => {
  test("save keeps it, removing and saving prunes it", async () => {
    const { storage, library, quiz, id, file } = await savedWithBackground();
    expect(await storage.readBytes(`media/${id}/${file}`)).toEqual(webm);
    await library.save(quiz, id);
    expect(await storage.readBytes(`media/${id}/${file}`)).toEqual(webm);
    await library.save(withAppearance(quiz, null), id);
    expect(await storage.readBytes(`media/${id}/${file}`)).toBeNull();
  });

  test("duplicate, export and import carry it; delete removes it", async () => {
    const { storage, library, quiz, id, file } = await savedWithBackground();
    const copy = await library.duplicate(id);
    expect(await storage.readBytes(`media/${copy}/${file}`)).toEqual(webm);

    const other = new MemoryStorage();
    const bundle = await exportQuizBundle(storage, quiz);
    const imported = await importQuizBundle(other, new QuizLibrary(other), bundle.bytes);
    expect(await other.readBytes(`media/${imported.id}/${file}`)).toEqual(webm);
    expect(quizAppearance(imported.quiz)?.background).toBe(file);

    await library.remove(id);
    expect(await storage.readBytes(`media/${id}/${file}`)).toBeNull();
  });

  test("a saved game still holds it after the look is removed or the quiz deleted", async () => {
    const { storage, library, quiz, id, file } = await savedWithBackground();
    await saveSession(storage, GameSession.create(quiz, ["A", "B"], "s1"));
    await library.save(withAppearance(quiz, null), id);
    expect(await storage.readBytes(`media/${id}/${file}`)).toEqual(webm);
    await library.remove(id);
    expect(await storage.readBytes(`media/${id}/${file}`)).toEqual(webm);
  });

  test("bundle import refuses wrong content, and a missing or undeclared file", async () => {
    const { storage, quiz, file } = await savedWithBackground();
    const files = unzipSync((await exportQuizBundle(storage, quiz)).bytes);
    const attempt = (change: (copy: Record<string, Uint8Array>) => void) => {
      const copy = { ...files };
      change(copy);
      const target = new MemoryStorage();
      return importQuizBundle(target, new QuizLibrary(target), zipSync(copy));
    };
    await expect(attempt((c) => (c[`media/${file}`] = strToU8("not a video")))).rejects.toThrow();
    await expect(attempt((c) => delete c[`media/${file}`])).rejects.toThrow();
    await expect(
      attempt((c) => {
        const manifest = JSON.parse(strFromU8(c["manifest.json"] ?? new Uint8Array()));
        c["manifest.json"] = strToU8(JSON.stringify({ ...manifest, media: [] }));
      }),
    ).rejects.toThrow();
  });
});

describe("app background", () => {
  test("a video is stored as is, within the background limits", async () => {
    const storage = new MemoryStorage();
    const name = await importBackground(storage, clip, playable);
    expect(name).toMatch(/^[0-9a-f]{24}\.webm$/);
    expect(await storage.readBytes(`backgrounds/${name}`)).toEqual(webm);

    const empty = new MemoryStorage();
    const add = (file: File, edge = 1920) => importBackground(empty, file, async () => edge);
    await expect(add(new File([strToU8("plain text here")], "a.txt"))).rejects.toThrow(
      /video|видео/i,
    );
    await expect(add(clip, BACKGROUND_VIDEO.edge + 1)).rejects.toThrow(/3840/);
    await expect(add(clip, 0)).rejects.toThrow();
    const huge = new Uint8Array(BACKGROUND_VIDEO.bytes + 1);
    huge.set(webm);
    await expect(add(new File([huge], "big.webm"))).rejects.toThrow(/50/);
    expect(await empty.list("backgrounds")).toEqual([]);
  });

  test("readStageBlob reads through the root, including an account folder", async () => {
    const root = new MemoryStorage();
    const k = "a".repeat(32);
    const name = await importBackground(scoped(root, `accounts/${k}`), clip, playable);
    expect(await readStageBlob(root, name)).toBeNull();
    const found = await readStageBlob(root, `accounts/${k}/backgrounds/${name}`);
    expect(found?.video).toBe(true);
    expect(found?.blob.type).toBe("video/webm");
    expect(await readStageBlob(root, "../settings.json")).toBeNull();
    expect(parseStageRef(`backgrounds/${name}`)?.video).toBe(true);
  });

  test("storeMediaCopy refuses what an import would refuse", async () => {
    const storage = new MemoryStorage();
    await expect(storeMediaCopy(storage, "q", new Blob(["x"]), "mp4")).rejects.toThrow();
    await expect(storeMediaCopy(storage, "q", new Blob(["x"]), "svg")).rejects.toThrow();
    expect(await storage.list("media/q")).toEqual([]);
  });

  test("backup carries an app video and refuses a renamed non-video", async () => {
    const storage = new MemoryStorage();
    const name = await importBackground(storage, clip, playable);
    const restored = new MemoryStorage();
    await restoreBackup(restored, (await exportBackup(storage)).bytes, "local");
    expect(await restored.readBytes(`backgrounds/${name}`)).toEqual(webm);

    await storage.writeBytesAtomic(`backgrounds/${"b".repeat(24)}.mp4`, strToU8("not a video"));
    const target = new MemoryStorage();
    await expect(
      restoreBackup(target, (await exportBackup(storage)).bytes, "local"),
    ).rejects.toThrow();
    expect(await target.list("backgrounds")).toEqual([]);
  });
});
