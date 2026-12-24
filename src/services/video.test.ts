import { describe, expect, test } from "bun:test";
import { createDemoQuiz } from "../core/quiz";
import { MAX_VIDEO_BYTES } from "../core/video";
import { exportBackup, restoreBackup } from "./backup";
import { exportQuizBundle, godotCannotPlay, importQuizBundle } from "./bundles";
import { QuizLibrary } from "./library";
import { importVideo } from "./media";
import { MemoryStorage } from "./memory";
import { blockedMessage, blockedOnline } from "./text-only";

const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const playable = async (): Promise<boolean> => true;

async function savedWithVideo() {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const { file, token } = await importVideo(
    storage,
    "draft-v",
    new File([webm], "clip.webm"),
    playable,
  );
  const quiz = createDemoQuiz();
  const question = quiz.themes[0]?.questions[0];
  if (!question || question.type === "unsupported") throw new Error("demo quiz has no question");
  question.text = `Watch ${token}`;
  const saved = await library.save({ ...quiz, title: "Video" }, "", "draft-v");
  return { storage, library, file, ...saved };
}

describe("video storage", () => {
  test("import refuses a wrong container, an oversize file and an unplayable one", async () => {
    const storage = new MemoryStorage();
    const add = (bytes: Uint8Array<ArrayBuffer>, ok = true) =>
      importVideo(storage, "q", new File([bytes], "a.webm"), async () => ok);
    await expect(add(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow();
    await expect(add(new Uint8Array(MAX_VIDEO_BYTES + 1))).rejects.toThrow();
    await expect(add(webm, false)).rejects.toThrow();
    expect(await storage.list("media/q")).toEqual([]);
  });

  test("save keeps the video, and a bundle and a backup carry it unchanged", async () => {
    const { storage, quiz, id, file } = await savedWithVideo();
    expect(await storage.readBytes(`media/${id}/${file}`)).toEqual(webm);
    expect(godotCannotPlay(quiz)).toBe(true);

    const bundle = await exportQuizBundle(storage, quiz);
    const other = new MemoryStorage();
    const imported = await importQuizBundle(other, new QuizLibrary(other), bundle.bytes);
    expect(await other.readBytes(`media/${imported.id}/${file}`)).toEqual(webm);

    const restored = new MemoryStorage();
    await restoreBackup(restored, (await exportBackup(storage)).bytes, "local");
    expect(await restored.readBytes(`media/${id}/${file}`)).toEqual(webm);
  });

  test("a corrupt video is refused by bundle import and backup restore", async () => {
    const { storage, quiz, id, file } = await savedWithVideo();
    await storage.writeBytesAtomic(`media/${id}/${file}`, new Uint8Array([9, 9, 9, 9]));
    const bundle = await exportQuizBundle(storage, quiz);
    const other = new MemoryStorage();
    await expect(importQuizBundle(other, new QuizLibrary(other), bundle.bytes)).rejects.toThrow();
    const restored = new MemoryStorage();
    await expect(
      restoreBackup(restored, (await exportBackup(storage)).bytes, "local"),
    ).rejects.toThrow();
    expect(await restored.listRoot()).toEqual([]);
  });

  test("online surfaces refuse a video quiz with their own message", async () => {
    const { quiz } = await savedWithVideo();
    expect(blockedOnline(quiz)).toBe(true);
    expect(blockedMessage(quiz)).toMatch(/Video|Видео/);
    const cloud = new QuizLibrary(new MemoryStorage(), { cloudWrite: true });
    expect(() => cloud.assertWritable(quiz)).toThrow();
  });
});
