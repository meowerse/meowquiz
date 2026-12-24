import { describe, expect, test } from "bun:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { exportBackup, restoreBackup } from "./backup";
import { createBlankQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";
import {
  loadWorkspace,
  saveSession,
  sessionQueue,
  sessionQuizPath,
  sessionQuizQuarantinePath,
  settingsJournal,
} from "./persistence";

const encoder = new TextEncoder();

function seeded(): MemoryStorage {
  const storage = new MemoryStorage();
  storage.files.set("quizzes/Кот.json", encoder.encode(JSON.stringify({ title: "Кот" })));
  storage.files.set("media/Кот/pic.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  storage.files.set("backgrounds/stage.webp", new Uint8Array([0x52, 0x49, 0x46, 0x46]));
  storage.files.set("settings.json", encoder.encode('{"teamCount":4}'));
  storage.files.set("session.json", encoder.encode('{"schema":1}'));
  return storage;
}

function backupArchiveWith(files: string[]): Uint8Array {
  return zipSync({
    "backup.json": [
      strToU8(
        JSON.stringify({
          format: "meowquiz.backup",
          format_version: 1,
          created_at: "2026-01-01",
          files,
        }),
      ),
      { level: 6 },
    ],
    "quizzes/a.json": [strToU8("{}"), { level: 6 }],
  });
}

describe("portable backup", () => {
  test("round-trips quizzes, media, wallpaper, settings and the session", async () => {
    const source = seeded();
    const backup = await exportBackup(source);
    expect(backup.filename).toMatch(/^meowquiz-backup-\d{4}-\d{2}-\d{2}T\d{6}\.mquiz$/);
    expect(backup.files).toBe(5);
    expect(backup.bytes.byteLength).toBeGreaterThan(0);

    const target = new MemoryStorage();
    const result = await restoreBackup(target, backup.bytes);
    expect(result).toEqual({ files: 5, quizzes: 1, settings: true, session: true });
    expect([...target.files.keys()].toSorted()).toEqual([...source.files.keys()].toSorted());
    expect(new TextDecoder().decode(target.files.get("settings.json"))).toBe('{"teamCount":4}');
    expect(target.files.get("media/Кот/pic.png")).toEqual(
      source.files.get("media/Кот/pic.png") ?? new Uint8Array(),
    );
  });

  test("restores as a merge and keeps quizzes that are not in the backup", async () => {
    const backup = await exportBackup(seeded());
    const target = new MemoryStorage();
    target.files.set("quizzes/Свой.json", encoder.encode('{"title":"Свой"}'));

    await restoreBackup(target, backup.bytes);
    expect(target.files.has("quizzes/Свой.json")).toBe(true);
    expect(target.files.has("quizzes/Кот.json")).toBe(true);
  });

  test("rejects foreign files, traversal and a wrong manifest", async () => {
    const good = await exportBackup(seeded());
    const evil = zipSync({
      "backup.json": [
        strToU8(
          JSON.stringify({
            format: "meowquiz.backup",
            format_version: 1,
            created_at: "2026-01-01",
            files: ["quizzes/ok.json", "evil.txt"],
          }),
        ),
        { level: 6 },
      ],
      "quizzes/ok.json": [strToU8("{}"), { level: 6 }],
      "evil.txt": [strToU8("x"), { level: 6 }],
    });
    const target = new MemoryStorage();
    await expect(restoreBackup(target, evil)).rejects.toThrow("Недопустимый путь");
    expect(target.files.size).toBe(0);

    const traversal = zipSync({
      "backup.json": [
        strToU8(
          JSON.stringify({
            format: "meowquiz.backup",
            format_version: 1,
            created_at: "2026-01-01",
            files: ["../escape.json"],
          }),
        ),
        { level: 6 },
      ],
      "../escape.json": [strToU8("{}"), { level: 6 }],
    });
    await expect(restoreBackup(new MemoryStorage(), traversal)).rejects.toThrow(
      "Недопустимый путь",
    );

    const wrong = zipSync({
      "backup.json": [
        strToU8(JSON.stringify({ format: "justgame.quiz", format_version: 1, files: [] })),
        { level: 6 },
      ],
    });
    await expect(restoreBackup(new MemoryStorage(), wrong)).rejects.toThrow(
      "не совместимая резервная копия",
    );
    await expect(restoreBackup(new MemoryStorage(), new Uint8Array())).rejects.toThrow("пустой");
    expect(good.bytes.byteLength).toBeGreaterThan(0);
  });

  test("validates the whole archive before writing anything", async () => {
    const partial = zipSync({
      "backup.json": [
        strToU8(
          JSON.stringify({
            format: "meowquiz.backup",
            format_version: 1,
            created_at: "2026-01-01",
            files: ["quizzes/a.json", "quizzes/missing.json"],
          }),
        ),
        { level: 6 },
      ],
      "quizzes/a.json": [strToU8('{"schema":2}'), { level: 6 }],
    });
    const target = new MemoryStorage();
    await expect(restoreBackup(target, partial)).rejects.toThrow("нет файла quizzes/missing.json");
    expect(target.files.size).toBe(0);

    const manifestFile = zipSync({
      "backup.json": [
        strToU8(
          JSON.stringify({
            format: "meowquiz.backup",
            format_version: 1,
            created_at: "2026-01-01",
            files: ["backup.json"],
          }),
        ),
        { level: 6 },
      ],
    });
    await expect(restoreBackup(target, manifestFile)).rejects.toThrow("backup.json не может быть");
    expect(target.files.size).toBe(0);
  });

  test("rejects duplicate, case-only and oversized manifests before writing", async () => {
    const target = new MemoryStorage();
    await expect(
      restoreBackup(target, backupArchiveWith(["quizzes/a.json", "quizzes/a.json"])),
    ).rejects.toThrow("Повторяющийся файл");
    await expect(
      restoreBackup(target, backupArchiveWith(["quizzes/a.json", "quizzes/A.json"])),
    ).rejects.toThrow("регистром");
    const tooMany = Array.from({ length: 6001 }, () => "quizzes/a.json");
    await expect(restoreBackup(target, backupArchiveWith(tooMany))).rejects.toThrow(
      "слишком много файлов",
    );
    expect(target.files.size).toBe(0);
  });

  test("rejects Windows device names inside the archive", async () => {
    const reserved = zipSync({
      "backup.json": [
        strToU8(
          JSON.stringify({
            format: "meowquiz.backup",
            format_version: 1,
            created_at: "2026-01-01",
            files: ["quizzes/CON.json"],
          }),
        ),
        { level: 6 },
      ],
      "quizzes/CON.json": [strToU8("{}"), { level: 6 }],
    });
    await expect(restoreBackup(new MemoryStorage(), reserved)).rejects.toThrow("Недопустимый путь");
  });

  test("rejects session-quiz names that are not lowercase 64-hex revisions", async () => {
    for (const name of [
      "session-quiz/not-a-revision.json",
      `session-quiz/${"A".repeat(64)}.json`,
      `session-quiz/${"a".repeat(63)}.json`,
      `session-quiz/${"a".repeat(64)}.txt`,
    ]) {
      const archive = zipSync({
        "backup.json": [
          strToU8(
            JSON.stringify({
              format: "meowquiz.backup",
              format_version: 1,
              created_at: "2026-01-01",
              files: [name],
            }),
          ),
          { level: 6 },
        ],
        [name]: [strToU8("{}"), { level: 6 }],
      });
      await expect(restoreBackup(new MemoryStorage(), archive)).rejects.toThrow(
        "Недопустимый путь",
      );
    }
  });

  test("a backup taken after dropping an image keeps what the saved game needs", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const first = await library.save(createBlankQuiz("Игра"));
    const quiz = first.quiz;
    const theme = quiz.themes[0];
    if (!theme) throw new Error("нет темы");
    theme.questions[0] = { type: "text", text: "[[img:pic.webp]]", answer: "Да" };
    await storage.writeBytesAtomic(`media/${first.id}/pic.webp`, new Uint8Array([1]));
    await saveSession(storage, GameSession.create(quiz, ["A", "B"]));
    await library.save(createBlankQuiz("Игра"), first.id);
    const archive = await exportBackup(storage);
    const target = new MemoryStorage();
    await restoreBackup(target, archive.bytes);
    expect(await target.readBytes(`media/${first.id}/pic.webp`)).toEqual(new Uint8Array([1]));
    expect((await loadWorkspace(target)).session?.quiz.id).toBe(first.id);
  });
});

test("backup materializes a referenced quarantine-only snapshot under its canonical path", async () => {
  const source = new MemoryStorage();
  const game = GameSession.create(createBlankQuiz("Карантин"), ["A", "B"]);
  game.openQuestion(0, 0);
  game.resolve(true);
  await saveSession(source, game, 100);
  const raw = JSON.parse((await source.readText("session.json")) ?? "{}") as {
    checkpoint: { quizRevision: string };
  };
  const canonical = sessionQuizPath(raw.checkpoint.quizRevision);
  const snapshot = await source.readText(canonical);
  if (snapshot === null) throw new Error("missing snapshot");
  await source.writeTextAtomic(sessionQuizQuarantinePath(raw.checkpoint.quizRevision), snapshot);
  await source.remove(canonical);

  const archive = await exportBackup(source);
  const entries = unzipSync(archive.bytes);
  expect(new TextDecoder().decode(entries[canonical])).toBe(snapshot);
  expect(Object.keys(entries)).not.toContain(
    sessionQuizQuarantinePath(raw.checkpoint.quizRevision),
  );

  const target = new MemoryStorage();
  await restoreBackup(target, archive.bytes);
  expect(await target.readText(canonical)).toBe(snapshot);
  const restored = await loadWorkspace(target);
  expect(restored.session?.sessionId).toBe(game.sessionId);
  expect(restored.session?.answeredCount).toBe(1);
});

test("backup does not materialize an invalid quarantine snapshot", async () => {
  const source = new MemoryStorage();
  const game = GameSession.create(createBlankQuiz("Плохой карантин"), ["A", "B"]);
  await saveSession(source, game, 100);
  const raw = JSON.parse((await source.readText("session.json")) ?? "{}") as {
    checkpoint: { quizRevision: string };
  };
  const canonical = sessionQuizPath(raw.checkpoint.quizRevision);
  await source.remove(canonical);
  await source.writeTextAtomic(
    sessionQuizQuarantinePath(raw.checkpoint.quizRevision),
    JSON.stringify({ schema: 1, revision: raw.checkpoint.quizRevision, quiz: { title: "broken" } }),
  );

  const entries = unzipSync((await exportBackup(source)).bytes);
  expect(Object.keys(entries)).not.toContain(canonical);
});

test("backup round-trips a session tombstone without creating a resumable game", async () => {
  const source = seeded();
  await source.writeTextAtomic("session.json", JSON.stringify({ savedAt: 123, deleted: true }));
  const target = new MemoryStorage();
  await restoreBackup(target, (await exportBackup(source)).bytes);
  expect((await loadWorkspace(target)).session).toBeNull();
  expect((await loadWorkspace(target)).stamps.session).toBe(123);
});

test("restore supersedes a pending settings journal", async () => {
  const journal = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => journal.get(key) ?? null,
    setItem: (key: string, value: string) => {
      journal.set(key, value);
    },
    removeItem: (key: string) => {
      journal.delete(key);
    },
  };
  const { DEFAULT_SETTINGS } = await import("../core/settings");
  settingsJournal("restore-test").put(Date.now() + 100000, { ...DEFAULT_SETTINGS, teamCount: 12 });
  const target = new MemoryStorage();
  await restoreBackup(target, (await exportBackup(seeded())).bytes, "restore-test");
  expect((await loadWorkspace(target, "restore-test")).settings.teamCount).toBe(4);
});

function memoryJournals(): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  return store;
}

test("session-only restore clears both the settings and session journals", async () => {
  const store = memoryJournals();
  const source = new MemoryStorage();
  const game = GameSession.create(createBlankQuiz("Сессия"), ["A", "B"]);
  await saveSession(source, game, 100);
  const archive = await exportBackup(source);
  const scope = "session-only";
  const { DEFAULT_SETTINGS } = await import("../core/settings");
  settingsJournal(scope).put(Date.now() + 100_000, { ...DEFAULT_SETTINGS, teamCount: 12 });
  const failing = Object.create(new MemoryStorage()) as MemoryStorage;
  failing.writeTextIfNewer = async () => {
    throw new Error("journal only");
  };
  const journaled = GameSession.create(createBlankQuiz("Журнал"), ["J", "B"]);
  const queue = sessionQueue(failing, {}, scope);
  queue.save(journaled);
  expect(await queue.flush()).toBe(false);
  const prefix = "meowquiz:journal:session-only";
  expect(store.has(prefix)).toBe(true);
  expect(store.has(`${prefix}:session`)).toBe(true);

  const target = new MemoryStorage();
  const result = await restoreBackup(target, archive.bytes, scope);
  expect(result).toMatchObject({ settings: false, session: true });
  expect(store.has(prefix)).toBe(false);
  expect(store.has(`${prefix}:session`)).toBe(false);
  const workspace = await loadWorkspace(target, scope);
  expect(workspace.session?.sessionId).toBe(game.sessionId);
  expect(workspace.settings.teamCount).toBe(DEFAULT_SETTINGS.teamCount);
});

test("restoring an account space also clears its legacy raw-sub journals", async () => {
  const store = memoryJournals();
  const k = "a".repeat(32);
  const archive = await exportBackup(seeded());
  const target = new MemoryStorage();
  await target.writeTextAtomic("sync.json", JSON.stringify({ v: 1, sub: "acct_alice" }));
  const { DEFAULT_SETTINGS } = await import("../core/settings");
  settingsJournal(k).put(100, { ...DEFAULT_SETTINGS, teamCount: 7 });
  store.set(
    "meowquiz:journal:acct_alice",
    JSON.stringify({
      stamp: 90,
      text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 5 }),
    }),
  );
  store.set("meowquiz:journal:acct_alice:session", JSON.stringify({ stamp: 90, deleted: true }));
  store.set(
    "meowquiz:journal:local",
    JSON.stringify({ stamp: 90, text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 3 }) }),
  );

  await restoreBackup(target, archive.bytes, k);
  expect(store.has(`meowquiz:journal:${k}`)).toBe(false);
  expect(store.has("meowquiz:journal:acct_alice")).toBe(false);
  expect(store.has("meowquiz:journal:acct_alice:session")).toBe(false);
  expect(store.has("meowquiz:journal:local")).toBe(true);
});

test("a failed restore preserves the pending pre-restore journals", async () => {
  const store = memoryJournals();
  const scope = "restore-fail";
  const { DEFAULT_SETTINGS } = await import("../core/settings");
  settingsJournal(scope).put(Date.now() + 100_000, { ...DEFAULT_SETTINGS, teamCount: 9 });
  const failing = Object.create(new MemoryStorage()) as MemoryStorage;
  failing.writeTextIfNewer = async () => {
    throw new Error("journal only");
  };
  const queue = sessionQueue(failing, {}, scope);
  queue.save(GameSession.create(createBlankQuiz("Журнал"), ["J", "B"]));
  expect(await queue.flush()).toBe(false);
  const prefix = "meowquiz:journal:restore-fail";
  expect(store.has(prefix)).toBe(true);
  expect(store.has(`${prefix}:session`)).toBe(true);

  const target = new MemoryStorage();
  const broken = Object.create(target) as MemoryStorage;
  broken.writeBytesAtomic = async (path, bytes) => {
    if (path === "session.json") throw new Error("restore disk full");
    return target.writeBytesAtomic(path, bytes);
  };
  await expect(restoreBackup(broken, (await exportBackup(seeded())).bytes, scope)).rejects.toThrow(
    "restore disk full",
  );
  expect(store.has(prefix)).toBe(true);
  expect(store.has(`${prefix}:session`)).toBe(true);
});
