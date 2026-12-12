import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../contracts/storage";
import { createBlankQuiz, createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { MemoryStorage } from "./memory";
import {
  clearSession,
  loadWorkspace,
  saveSession,
  saveSettings,
  sessionQueue,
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
