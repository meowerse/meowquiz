import { setLanguagePref } from "../i18n";
import { describe, expect, test } from "bun:test";
import { formatBytes, loadStorageStats } from "./stats";
import { MemoryStorage } from "./memory";

describe("storage stats", () => {
  test("counts quizzes, media, backgrounds and snapshots without reading them", async () => {
    const storage = new MemoryStorage();
    storage.files.set("quizzes/a.json", new TextEncoder().encode("{}"));
    storage.files.set("media/a/pic.webp", new Uint8Array(2048));
    storage.files.set("backgrounds/stage.webp", new Uint8Array(4096));
    storage.files.set("session-quiz/snap.json", new Uint8Array(512));
    storage.files.set("settings.json", new TextEncoder().encode("{}"));

    const stats = await loadStorageStats(storage);
    expect(stats.quizzes).toEqual({ files: 1, bytes: 2 });
    expect(stats.media).toEqual({ files: 1, bytes: 2048 });
    expect(stats.backgrounds).toEqual({ files: 1, bytes: 4096 });
    expect(stats.snapshots).toEqual({ files: 1, bytes: 512 });
    expect(stats.totalFiles).toBe(4);
    expect(stats.totalBytes).toBe(6658);
  });

  test("formats sizes in Russian", () => {
    expect(formatBytes(0)).toBe("0 КБ");
    expect(formatBytes(512)).toBe("1 КБ");
    expect(formatBytes(2048)).toBe("2 КБ");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5,0 МБ");
    expect(formatBytes(24 * 1024 * 1024)).toBe("24 МБ");
  });

  test("formats sizes in English with a decimal point", () => {
    setLanguagePref("en");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    setLanguagePref("ru");
  });
});
