import { describe, expect, test } from "bun:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { createDemoQuiz } from "../core/quiz";
import { backupParts, restoreBackup, type BackupResult } from "./backup";
import { importQuizBundle } from "./bundles";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";

const CAP = 64 * 1024;
const VIDEO = "aaaaaaaaaaaaaaaaaaaaaaaa";

/** Incompressible bytes behind a WebM header. */
function webm(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed;
  for (let index = 0; index < size; index += 1) {
    state = (state * 48_271) % 2_147_483_647;
    bytes[index] = state & 255;
  }
  bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
  return bytes;
}

async function filled(): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (let index = 0; index < 7; index += 1) {
    files.set(
      `media/q${index % 2}/${VIDEO.slice(1)}${index}.webm`,
      webm(20_000 + index, index + 1),
    );
  }
  files.set("backgrounds/wall.png", webm(9_000, 40));
  files.set("quizzes/q0.json", strToU8(JSON.stringify({ title: "zero" })));
  files.set("quizzes/q1.json", strToU8(JSON.stringify({ title: "one" })));
  files.set("settings.json", strToU8("{}"));
  return files;
}

async function collectParts(storage: MemoryStorage, cap = CAP): Promise<BackupResult[]> {
  const parts: BackupResult[] = [];
  for await (const part of backupParts(storage, cap)) parts.push(part);
  return parts;
}

describe("multi-part backup", () => {
  test("one export shares a timestamp that sorts after older date-only names", async () => {
    const storage = new MemoryStorage();
    for (const [path, bytes] of await filled()) await storage.writeBytesAtomic(path, bytes);
    const names = (await collectParts(storage)).map((part) => part.filename);
    const stamps = new Set(names.map((name) => name.replace(/-part\d+of\d+\.mquiz$/, "")));
    expect(stamps.size).toBe(1);
    const [stamp] = [...stamps];
    expect(stamp).toMatch(/^meowquiz-backup-\d{4}-\d{2}-\d{2}T\d{6}$/);
    const older = `${stamp?.slice(0, -7)}.mquiz`;
    expect([...names, older].toSorted().at(-1)).not.toBe(older);
  });

  test("parts stay under the cap and restore identically in any order", async () => {
    const files = await filled();
    const storage = new MemoryStorage();
    for (const [path, bytes] of files) await storage.writeBytesAtomic(path, bytes);
    const parts = await collectParts(storage);
    expect(parts.length).toBeGreaterThan(2);
    for (const [index, part] of parts.entries()) {
      expect(part.bytes.byteLength).toBeLessThanOrEqual(CAP);
      const unpacked = Object.values(unzipSync(part.bytes));
      expect(unpacked.reduce((sum, bytes) => sum + bytes.byteLength, 0)).toBeLessThanOrEqual(CAP);
      expect(part.filename).toEndWith(`-part${index + 1}of${parts.length}.mquiz`);
      const names = Object.keys(unzipSync(part.bytes));
      // Quizzes and settings travel together in the last part.
      expect(names.includes("settings.json")).toBe(index === parts.length - 1);
      expect(names.includes("quizzes/q0.json")).toBe(index === parts.length - 1);
    }
    for (const order of [parts, parts.toReversed()]) {
      const target = new MemoryStorage();
      for (const part of order) await restoreBackup(target, part.bytes);
      for (const [path, bytes] of files) expect(await target.readBytes(path)).toEqual(bytes);
    }
  });

  test("under the cap it is one plainly named file", async () => {
    const storage = new MemoryStorage();
    await storage.writeBytesAtomic("settings.json", strToU8("{}"));
    const parts = await collectParts(storage);
    expect(parts.map((part) => part.parts)).toEqual([1]);
    expect(parts[0]?.filename).toMatch(/^meowquiz-backup-\d{4}-\d\d-\d\dT\d{6}\.mquiz$/);
  });

  test("an item larger than a part is named", async () => {
    const storage = new MemoryStorage();
    await storage.writeBytesAtomic(`media/q/${VIDEO}.webm`, webm(CAP, 1));
    await expect(collectParts(storage)).rejects.toThrow(`media/q/${VIDEO}.webm`);
  });

  test("a video name restore would refuse is left out and reported", async () => {
    const storage = new MemoryStorage();
    await storage.writeBytesAtomic("media/q/clip.mp4", webm(100, 1));
    await storage.writeBytesAtomic("settings.json", strToU8("{}"));
    const [backup] = await collectParts(storage);
    expect(backup?.skipped).toEqual(["media/q/clip.mp4"]);
    const target = new MemoryStorage();
    await restoreBackup(target, backup?.bytes ?? new Uint8Array());
    expect(await target.readBytes("media/q/clip.mp4")).toBeNull();
  });
});

describe("bundle size limits", () => {
  test("an oversize quiz.json is refused before it is inflated", async () => {
    const archive = zipSync({ "quiz.json": new Uint8Array(5 * 1024 * 1024) });
    // Break the deflate stream: inflating it would now fail with another message.
    archive.fill(0xff, 30 + "quiz.json".length, 30 + "quiz.json".length + 16);
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    await library.save(createDemoQuiz(), "", "");
    await expect(importQuizBundle(storage, library, archive)).rejects.toThrow("quiz.json");
  });
});
