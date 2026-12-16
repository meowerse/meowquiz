import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../contracts/storage";
import type { Quiz } from "../contracts/quiz";
import { contentHash } from "../core/content-hash";
import { createBlankQuiz, createDemoQuiz, serializeQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";
import {
  clearSession,
  loadWorkspace,
  readSavedSession,
  saveSession,
  saveSettings,
  sessionQueue,
  sessionQuizPath,
  stampOf,
} from "./persistence";
import { DEFAULT_SETTINGS } from "../core/settings";

describe("unfinished game storage", () => {
  test("deleting the saved game keeps a tombstone and all other files", async () => {
    const storage = new MemoryStorage();
    await storage.writeTextAtomic("quizzes/q1.mquiz", "quiz");
    await storage.writeBytesAtomic("media/a.png", new Uint8Array([1]));
    await saveSettings(storage, DEFAULT_SETTINGS);
    await saveSession(storage, GameSession.create(createDemoQuiz(), ["A", "B"]));
    const before = [...storage.files.keys()].toSorted();

    await clearSession(storage);

    expect([...storage.files.keys()].toSorted()).toEqual(before);
    expect(JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "null")).toMatchObject({
      deleted: true,
    });
    expect((await loadWorkspace(storage)).session).toBeNull();
  });

  test("finishing keeps scores and persists a finished game", async () => {
    const storage = new MemoryStorage();
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    const score = session.teams[0]?.score;
    expect(score).toBeGreaterThan(0);
    session.openQuestion(0, 1); // an open question is closed, not scored
    session.finishEarly();
    await saveSession(storage, session);

    const loaded = (await loadWorkspace(storage)).session;
    expect(loaded?.isFinished()).toBe(true);
    expect(loaded?.stage).toBe("results");
    expect(loaded?.teams[0]?.score).toBe(score);
    expect(loaded?.teams[1]?.score).toBe(0);
  });
});

test("delete rejects both delayed writes and later edits from an older open copy; new games work", async () => {
  const storage = new MemoryStorage();
  const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
  await saveSession(storage, game, 100);
  const stale = (await loadWorkspace(storage)).session;
  if (!stale) throw new Error("missing saved game");
  await clearSession(storage, 200);
  expect(await saveSession(storage, stale, 150)).toBe(false);
  expect(await saveSession(storage, stale, 300)).toBe(false);
  expect((await loadWorkspace(storage)).session).toBeNull();
  expect(stampOf(await storage.readText(DATA_LAYOUT.session))).toBe(200);
  const fresh = GameSession.create(createDemoQuiz(), ["C", "D"]);
  expect(await saveSession(storage, fresh, 400)).toBe(true);
  expect(await saveSession(storage, stale, 500)).toBe(false);
  expect((await loadWorkspace(storage)).session?.sessionId).toBe(fresh.sessionId);
});

test("a finished game cannot be overwritten by an unfinished open copy", async () => {
  const storage = new MemoryStorage();
  const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
  await saveSession(storage, game, 100);
  const stale = (await loadWorkspace(storage)).session;
  if (!stale) throw new Error("missing saved game");
  game.finishEarly();
  await saveSession(storage, game, 200);
  expect(await saveSession(storage, stale, 300)).toBe(false);
  expect((await loadWorkspace(storage)).session?.isFinished()).toBe(true);
});

test("undoing the final answer is saved in the same tab", async () => {
  const storage = new MemoryStorage();
  const quiz = createBlankQuiz("One");
  const session = GameSession.create(quiz, ["A", "B"]);
  for (let theme = 0; theme < quiz.themes.length; theme += 1) {
    for (let question = 0; question < (quiz.themes[theme]?.questions.length ?? 0); question += 1) {
      session.openQuestion(theme, question);
      session.resolve(false);
    }
  }
  expect(session.isFinished()).toBe(true);
  expect(await saveSession(storage, session, 100)).toBe(true);
  expect(session.undoLastResolution()).toBe(true);
  expect(await saveSession(storage, session, 200)).toBe(true);
  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.isFinished()).toBe(false);
  expect(loaded?.answeredCount).toBe(session.totalQuestions - 1);
});

test("a restarted game gets a new identity and rejects a stale finished copy", async () => {
  const storage = new MemoryStorage();
  const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
  for (let theme = 0; theme < game.quiz.themes.length; theme += 1) {
    for (
      let question = 0;
      question < (game.quiz.themes[theme]?.questions.length ?? 0);
      question += 1
    ) {
      game.openQuestion(theme, question);
      game.resolve(false);
    }
  }
  expect(await saveSession(storage, game, 100)).toBe(true);
  const stale = (await loadWorkspace(storage)).session;
  if (!stale) throw new Error("missing saved results");
  const restarted = game.restarted();
  expect(restarted.sessionId).not.toBe(game.sessionId);
  expect(await saveSession(storage, restarted, 300)).toBe(true);
  expect(await saveSession(storage, stale, 400)).toBe(false);
  expect((await loadWorkspace(storage)).session?.sessionId).toBe(restarted.sessionId);
  expect((await loadWorkspace(storage)).session?.answeredCount).toBe(0);
});

test("equal stamps keep the first writer and notify the losing queue", async () => {
  const storage = new MemoryStorage();
  let superseded = 0;
  const a = sessionQueue(storage);
  const b = sessionQueue(storage, { onSuperseded: () => superseded++ });
  const realNow = Date.now;
  Date.now = () => 100;
  try {
    a.save(GameSession.create(createDemoQuiz(), ["A", "B"]));
    await a.flush();
    b.save(GameSession.create(createDemoQuiz(), ["C", "D"]));
    await b.flush();
  } finally {
    Date.now = realNow;
  }
  expect((await loadWorkspace(storage)).session?.teams[0]?.name).toBe("A");
  expect(superseded).toBe(1);
});

test("team ids, colors, archived state and history survive session save and backup reload", async () => {
  const { exportBackup, restoreBackup } = await import("./backup");
  const storage = new MemoryStorage();
  const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
  session.setTeamColor("team-2", 7);
  session.openQuestion(0, 0);
  session.resolve(true);
  expect(session.renameTeam("team-2", "Бета")).toBe(true);
  expect(session.moveTeam("team-2", "up")).toBe(true);
  expect(session.adjustTeamScore("team-3", 200)).toBe(true);
  expect(session.archiveTeam("team-1")).toBe(true);
  expect(session.archiveTeam("team-3")).toBe(true);
  await saveSession(storage, session, 1000);
  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.teams.map((team) => [team.id, team.name, team.colorIndex, team.archived])).toEqual(
    [
      ["team-2", "Бета", 7, undefined],
      ["team-1", "A", 0, true],
      ["team-3", "C", 2, true],
    ],
  );
  expect(loaded?.currentTeamId).toBe("team-2");
  expect(loaded?.team("team-1")?.score).toBe(100);
  expect(loaded?.team("team-3")?.score).toBe(200);
  expect(loaded?.answerHistory).toEqual([
    { themeIndex: 0, questionIndex: 0, teamId: "team-1", awarded: 100 },
  ]);
  expect(loaded?.activeTeams.map((team) => team.id)).toEqual(["team-2"]);

  const archive = (await exportBackup(storage)).bytes;
  const restoredStorage = new MemoryStorage();
  await restoreBackup(restoredStorage, archive);
  const restored = (await loadWorkspace(restoredStorage)).session;
  expect(restored?.teams).toEqual(loaded?.teams);
  expect(restored?.currentTeamId).toBe("team-2");
  expect(restored?.answerHistory).toEqual(loaded?.answerHistory);
  expect(restored?.archivedTeams.map((team) => team.id)).toEqual(["team-1", "team-3"]);
  expect(restored?.isFinished()).toBe(false);
});

test("an old session without team ids loads deterministically and saves stable ids", async () => {
  const storage = new MemoryStorage();
  const fresh = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
  fresh.openQuestion(0, 0);
  fresh.resolve(true);
  const legacy = JSON.parse(JSON.stringify(fresh.toState(0))) as Record<string, unknown>;
  for (const team of legacy["teams"] as Record<string, unknown>[]) delete team["id"];
  delete legacy["currentTeamId"];
  delete legacy["answerHistory"];
  (legacy["lastUndo"] as Record<string, unknown>) = {
    themeIndex: 0,
    questionIndex: 0,
    teamIndex: 0,
    awarded: 100,
  };
  legacy["currentTeamIndex"] = 1;
  await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(legacy));
  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.teams.map((team) => team.id)).toEqual(["team-1", "team-2", "team-3"]);
  expect(loaded?.currentTeamId).toBe("team-2");
  expect(loaded?.canUndo()).toBe(true);
  expect(loaded?.toState(0).lastUndo?.teamId).toBe("team-1");
  if (!loaded) throw new Error("missing legacy session");
  await saveSession(storage, loaded, 2000);
  const reloaded = (await loadWorkspace(storage)).session;
  expect(reloaded?.teams.map((team) => team.id)).toEqual(["team-1", "team-2", "team-3"]);
  expect(reloaded?.currentTeamId).toBe("team-2");
  expect(reloaded?.canUndo()).toBe(true);
});

function largeQuiz(): Quiz {
  const base = createBlankQuiz("Большая игра");
  return {
    ...base,
    id: "big",
    themes: Array.from({ length: 10 }, (_themeItem, themeIndex) => ({
      name: `Тема ${themeIndex + 1}`,
      questions: Array.from({ length: 10 }, (_questionItem, questionIndex) => ({
        type: "text" as const,
        text: `Вопрос ${themeIndex + 1}:${questionIndex + 1} ${"длинный текст ".repeat(16)}`,
        answer: `Ответ ${themeIndex + 1}:${questionIndex + 1} ${"слово ".repeat(12)}`,
      })),
    })),
  };
}

test("gameplay saves rewrite only the compact checkpoint; the quiz snapshot is written once", async () => {
  const storage = new MemoryStorage();
  const quiz = largeQuiz();
  const session = GameSession.create(quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  const writes: string[] = [];
  const counted = Object.create(storage) as MemoryStorage;
  counted.writeTextAtomic = async (path, text) => {
    writes.push(path);
    return storage.writeTextAtomic(path, text);
  };
  counted.writeTextIfNewer = async (path, text, stamp, readStamp, guard) => {
    writes.push(path);
    return storage.writeTextIfNewer(path, text, stamp, readStamp, guard);
  };
  expect(await saveSession(counted, session, 1000)).toBe(true);
  const sessionText = (await storage.readText(DATA_LAYOUT.session)) ?? "";
  const envelope = JSON.parse(sessionText) as {
    checkpoint: Record<string, unknown>;
    sessionGeneration: number;
    savedAt: number;
  };
  const revision = envelope.checkpoint["quizRevision"];
  if (typeof revision !== "string") throw new Error("missing quiz revision");
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  expect(writes).toEqual([sessionQuizPath(revision), DATA_LAYOUT.session]);
  expect(sessionText).not.toContain('"themes"');
  expect(sessionText).not.toContain('"questions"');
  expect(envelope.checkpoint["quizId"]).toBe("big");
  expect("quiz" in envelope.checkpoint).toBe(false);
  expect(envelope.checkpoint["teams"]).toHaveLength(2);

  const full = JSON.stringify(session.toState(1000));
  expect(sessionText.length).toBeLessThan(full.length / 4);
  expect(sessionText.length).toBeLessThan(4096);
  expect(await contentHash(serializeQuiz(quiz))).toBe(revision);

  const snapshotPath = sessionQuizPath(revision);
  const snapshotText = await storage.readText(snapshotPath);
  expect(snapshotText).toContain('"revision"');
  expect(snapshotText).toContain("длинный текст");

  writes.length = 0;
  session.resolve(true);
  session.openQuestion(0, 1);
  session.resolve(true);
  expect(await saveSession(counted, session, 2000)).toBe(true);
  expect(writes).toEqual([DATA_LAYOUT.session]);
  expect(await storage.readText(snapshotPath)).toBe(snapshotText);
  const after = (await storage.readText(DATA_LAYOUT.session)) ?? "";
  expect(after.length).toBeLessThan(full.length / 4);
  expect(after).not.toContain('"themes"');

  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.teams.map((team) => team.score)).toEqual([100, 200]);
  expect(loaded?.answeredCount).toBe(2);
  expect(loaded?.quiz.themes).toHaveLength(10);
  const firstQuestion = loaded?.quiz.themes[0]?.questions[0];
  expect(firstQuestion?.type).toBe("text");
  if (firstQuestion?.type === "text") expect(firstQuestion.text).toContain("длинный текст");
});

test("a legacy embedded-quiz session loads and upgrades to a checkpoint on next save", async () => {
  const storage = new MemoryStorage();
  const legacy = GameSession.create(createDemoQuiz(), ["A", "B"]);
  legacy.openQuestion(0, 0);
  legacy.resolve(true);
  await storage.writeTextAtomic(
    DATA_LAYOUT.session,
    JSON.stringify({ ...legacy.toState(0), savedAt: 50 }),
  );
  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.teams[0]?.score).toBe(100);
  expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toEqual([]);
  if (!loaded) throw new Error("missing legacy session");

  loaded.openQuestion(1, 1);
  loaded.resolve(false);
  expect(await saveSession(storage, loaded, 200)).toBe(true);
  const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as Record<
    string,
    unknown
  >;
  expect(raw["checkpoint"]).toBeDefined();
  expect(raw["quiz"]).toBeUndefined();
  expect(raw["sessionGeneration"]).toBe(50);
  expect(raw["savedAt"]).toBe(200);
  expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toHaveLength(1);
  const reloaded = (await loadWorkspace(storage)).session;
  expect(reloaded?.answeredCount).toBe(2);
  expect(reloaded?.currentTeamId).toBe(loaded.currentTeamId);
  expect(reloaded?.teams[0]?.score).toBe(100);
});

test("resume uses the immutable snapshot after the library quiz is edited or deleted", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Игра"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 100);

  const edited = createBlankQuiz("Игра");
  const editedTheme = edited.themes[0];
  if (editedTheme) {
    editedTheme.questions[0] = { type: "text", text: "Другой вопрос", answer: "Другой" };
  }
  await library.save(edited, saved.id);
  const afterEdit = (await loadWorkspace(storage)).session;
  expect(afterEdit?.quiz.title).toBe("Игра");
  expect(afterEdit?.answeredCount).toBe(1);
  const question = afterEdit?.quiz.themes[0]?.questions[0];
  expect(question?.type).toBe("text");
  if (question && question.type === "text") expect(question.text).not.toBe("Другой вопрос");

  await library.remove(saved.id);
  const afterDelete = (await loadWorkspace(storage)).session;
  expect(afterDelete?.teams[0]?.score).toBe(100);
  expect(afterDelete?.sessionId).toBe(session.sessionId);
});

test("a missing snapshot falls back only to a library quiz with the exact revision", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Игра"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 100);
  const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
    checkpoint: { quizRevision: string };
  };
  await storage.remove(sessionQuizPath(raw.checkpoint.quizRevision));
  const fallback = (await loadWorkspace(storage)).session;
  expect(fallback?.teams[0]?.score).toBe(100);

  const different = createBlankQuiz("Игра");
  const differentTheme = different.themes[0];
  if (differentTheme) {
    differentTheme.questions[0] = { type: "text", text: "Изменено", answer: "Нет" };
  }
  await library.save(different, saved.id);
  expect((await loadWorkspace(storage)).session).toBeNull();
});

test("snapshot loading rechecks primary after a quarantine miss", async () => {
  const storage = new MemoryStorage();
  const session = GameSession.create(createBlankQuiz("Игра"), ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 100);
  const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
    checkpoint: { quizRevision: string };
  };
  const primaryPath = sessionQuizPath(raw.checkpoint.quizRevision);
  const gated = Object.create(storage) as MemoryStorage;
  const readText = storage.readText.bind(storage);
  let primaryReads = 0;
  gated.readText = async (path) => {
    if (path === primaryPath) {
      primaryReads += 1;
      // Simulate recovery restoring primary then purging quarantine between reads.
      if (primaryReads === 1) return null;
    }
    return readText(path);
  };
  const loaded = await readSavedSession(gated);
  expect(loaded?.sessionId).toBe(session.sessionId);
  expect(primaryReads).toBe(2);
});

test("no checkpoint save is acknowledged before the checkpoint write commits", async () => {
  const storage = new MemoryStorage();
  const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);

  const gate: { release?: () => void; entered?: () => void } = {};
  const entered = new Promise<void>((resolve) => {
    gate.entered = resolve;
  });
  const gated = Object.create(storage) as MemoryStorage;
  const write = storage.writeTextIfNewer.bind(storage);
  gated.writeTextIfNewer = async (...args) => {
    gate.entered?.();
    await new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    return write(...args);
  };
  const pending = saveSession(gated, session, 100);
  await entered;
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect((await storage.readText(DATA_LAYOUT.session)) ?? null).toBeNull();
  gate.release?.();
  expect(await pending).toBe(true);
  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.teams[0]?.score).toBe(100);
});

test("failed snapshot or checkpoint writes leave no saved game and no acknowledged success", async () => {
  const storage = new MemoryStorage();
  const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
  game.openQuestion(0, 0);
  game.resolve(true);

  const failingSnapshot = Object.create(storage) as MemoryStorage;
  failingSnapshot.writeTextAtomic = async (path, text) => {
    if (path.startsWith(`${DATA_LAYOUT.sessionQuiz}/`)) throw new Error("snapshot disk full");
    return storage.writeTextAtomic(path, text);
  };
  await expect(saveSession(failingSnapshot, game, 100)).rejects.toThrow("snapshot disk full");
  expect(await storage.readText(DATA_LAYOUT.session)).toBeNull();

  const failingCheckpoint = Object.create(storage) as MemoryStorage;
  failingCheckpoint.writeTextIfNewer = async () => {
    throw new Error("checkpoint disk full");
  };
  await expect(saveSession(failingCheckpoint, game, 200)).rejects.toThrow("checkpoint disk full");
  expect(await storage.readText(DATA_LAYOUT.session)).toBeNull();
  expect(await readSavedSession(storage)).toBeNull();
});

test("checkpoint backup round-trips its snapshot after the library quiz is deleted", async () => {
  const { exportBackup, restoreBackup } = await import("./backup");
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Перенос"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 100);
  await library.remove(saved.id);

  const archive = (await exportBackup(storage)).bytes;
  const target = new MemoryStorage();
  const result = await restoreBackup(target, archive);
  expect(result.session).toBe(true);
  expect(await target.list(DATA_LAYOUT.sessionQuiz)).toHaveLength(1);
  const restored = (await loadWorkspace(target)).session;
  expect(restored?.sessionId).toBe(session.sessionId);
  expect(restored?.quiz.id).toBe(saved.id);
  expect(restored?.teams[0]?.score).toBe(100);
  expect(restored?.answeredCount).toBe(1);
});

test("a tampered snapshot with matching revision is rejected and falls back to the exact library quiz", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Оригинал"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 100);
  const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
    checkpoint: { quizRevision: string };
  };
  const revision = raw.checkpoint.quizRevision;
  const tampered = createBlankQuiz("Подмена");
  const tamperedTheme = tampered.themes[0];
  if (tamperedTheme) {
    tamperedTheme.questions[0] = { type: "text", text: "Другой вопрос", answer: "Другой" };
  }
  await storage.writeTextAtomic(
    sessionQuizPath(revision),
    JSON.stringify({ schema: 1, revision, quiz: serializeQuiz(tampered) }),
  );

  const fallback = (await loadWorkspace(storage)).session;
  expect(fallback?.quiz.title).toBe("Оригинал");
  const question = fallback?.quiz.themes[0]?.questions[0];
  expect(question?.type === "text" ? question.text : "").not.toBe("Другой вопрос");

  await library.remove(saved.id);
  expect((await loadWorkspace(storage)).session).toBeNull();
});

test("snapshot verification hashes the parsed quiz (empty title tamper is rejected)", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("q"));
  const session = GameSession.create({ ...saved.quiz, title: "q" }, ["A", "B"]);
  await saveSession(storage, session, 100);
  const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
    checkpoint: { quizRevision: string };
  };
  const revision = raw.checkpoint.quizRevision;
  const snapshot = JSON.parse((await storage.readText(sessionQuizPath(revision))) ?? "{}") as {
    schema: number;
    revision: string;
    quiz: { title: string };
  };
  snapshot.quiz.title = "";
  await storage.writeTextAtomic(sessionQuizPath(revision), JSON.stringify(snapshot));
  // The tampered snapshot has a different hash; change the library quiz content (same id) so
  // the fallback cannot accept it either.
  const original = createBlankQuiz("q");
  const theme = original.themes[0];
  if (theme) theme.questions[0] = { type: "text", text: "changed", answer: "a" };
  await library.save(original, saved.id);
  expect((await loadWorkspace(storage)).session).toBeNull();
});

test("a snapshot with an injected quiz id is repaired before the checkpoint", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Игра"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  const revision = await contentHash(serializeQuiz(saved.quiz));
  const snapshot = JSON.parse(
    JSON.stringify({ schema: 1, revision, quiz: serializeQuiz(saved.quiz) }),
  ) as { schema: number; revision: string; quiz: { id: string } };
  snapshot.quiz.id = "wrong-id";
  await storage.writeTextAtomic(sessionQuizPath(revision), JSON.stringify(snapshot));
  expect(await saveSession(storage, session, 100)).toBe(true);
  const repaired = JSON.parse((await storage.readText(sessionQuizPath(revision))) ?? "{}") as {
    quiz: { id?: string };
  };
  expect(repaired.quiz.id).toBeUndefined();
  expect((await loadWorkspace(storage)).session?.quiz.id).toBe(saved.id);
});

test("an existing corrupt snapshot is repaired before the checkpoint and survives library loss", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Игра"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  const revision = await contentHash(serializeQuiz(saved.quiz));
  await storage.writeTextAtomic(
    sessionQuizPath(revision),
    JSON.stringify({ schema: 1, revision, quiz: { title: "broken" } }),
  );

  expect(await saveSession(storage, session, 100)).toBe(true);
  const snapshotText = await storage.readText(sessionQuizPath(revision));
  const snapshot = JSON.parse(snapshotText ?? "{}") as {
    schema?: number;
    revision?: string;
    quiz?: unknown;
  };
  expect(snapshot.schema).toBe(1);
  expect(snapshot.revision).toBe(revision);
  expect(await contentHash(snapshot.quiz)).toBe(revision);

  await storage.remove(`${DATA_LAYOUT.quizzes}/${saved.id}.json`);
  session.openQuestion(0, 1);
  session.resolve(true);
  expect(await saveSession(storage, session, 200)).toBe(true);
  const loaded = (await loadWorkspace(storage)).session;
  expect(loaded?.answeredCount).toBe(2);
  expect(loaded?.quiz.title).toBe("Игра");
});

test("a stale copy keeps the stable quiz id across a rename and keeps media", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const quiz = createBlankQuiz("Старый");
  const quizTheme = quiz.themes[0];
  if (quizTheme) {
    quizTheme.questions[0] = { type: "text", text: "[[img:pic.webp]]", answer: "Да" };
  }
  const saved = await library.save(quiz);
  await storage.writeBytesAtomic(`media/${saved.id}/pic.webp`, new Uint8Array([1, 2, 3]));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 1000);
  const stale = (await loadWorkspace(storage)).session;
  if (!stale) throw new Error("missing saved game");

  const renamed = await library.save({ ...saved.quiz, title: "Новый" }, saved.id);
  expect(renamed.id).toBe(saved.id);
  expect(await storage.readBytes(`media/${renamed.id}/pic.webp`)).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  expect(await storage.readBytes(`media/${saved.id}/pic.webp`)).toEqual(new Uint8Array([1, 2, 3]));

  stale.openQuestion(0, 1);
  stale.resolve(true);
  expect(await saveSession(storage, stale, Date.now() + 10_000)).toBe(true);
  const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
    checkpoint: { quizId: string };
  };
  expect(raw.checkpoint.quizId).toBe(renamed.id);
  const reloaded = (await loadWorkspace(storage)).session;
  expect(reloaded?.quiz.id).toBe(renamed.id);
  expect(reloaded?.answeredCount).toBe(2);
  expect(reloaded?.teams[0]?.score).toBe(100);
  expect(await storage.readBytes(`media/${renamed.id}/pic.webp`)).toEqual(
    new Uint8Array([1, 2, 3]),
  );
});

test("checkpoint envelopes and snapshots require schema 1", async () => {
  const storage = new MemoryStorage();
  const library = new QuizLibrary(storage);
  const saved = await library.save(createBlankQuiz("Игра"));
  const session = GameSession.create(saved.quiz, ["A", "B"]);
  session.openQuestion(0, 0);
  session.resolve(true);
  await saveSession(storage, session, 1000);
  const validText = await storage.readText(DATA_LAYOUT.session);
  if (validText === null) throw new Error("missing session");
  const valid = JSON.parse(validText) as Record<string, unknown>;
  const revision = (valid["checkpoint"] as { quizRevision: string }).quizRevision;
  for (const schema of [undefined, 2]) {
    const raw: Record<string, unknown> = { ...valid };
    delete raw["schema"];
    if (schema !== undefined) raw["schema"] = schema;
    await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(raw));
    expect((await loadWorkspace(storage)).session).toBeNull();
  }
  await storage.writeTextAtomic(DATA_LAYOUT.session, validText);
  await storage.remove(`${DATA_LAYOUT.quizzes}/${saved.id}.json`);
  const snapshot = JSON.parse(
    (await storage.readText(sessionQuizPath(revision))) ?? "{}",
  ) as Record<string, unknown>;
  for (const schema of [undefined, 2]) {
    const raw: Record<string, unknown> = { ...snapshot };
    delete raw["schema"];
    if (schema !== undefined) raw["schema"] = schema;
    await storage.writeTextAtomic(sessionQuizPath(revision), JSON.stringify(raw));
    expect((await loadWorkspace(storage)).session).toBeNull();
  }
});

test("repeated saves validate the expected snapshot path without listing the directory", async () => {
  const storage = new MemoryStorage();
  let lists = 0;
  const counted = Object.create(storage) as MemoryStorage;
  counted.list = async (path) => {
    lists += 1;
    return storage.list(path);
  };
  const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
  expect(await saveSession(counted, session, 1000)).toBe(true);
  expect(lists).toBe(0);
  session.openQuestion(0, 0);
  session.resolve(true);
  expect(await saveSession(counted, session, 2000)).toBe(true);
  expect(lists).toBe(0);
  expect((await loadWorkspace(counted)).session?.answeredCount).toBe(1);
});
