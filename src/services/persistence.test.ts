import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../contracts/storage";
import { createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { MemoryStorage } from "./memory";
import { clearSession, loadWorkspace, saveSession, saveSettings } from "./persistence";
import { DEFAULT_SETTINGS } from "../core/settings";

describe("unfinished game storage", () => {
  test("deleting the saved game removes only session.json", async () => {
    const storage = new MemoryStorage();
    await storage.writeTextAtomic("quizzes/q1.mquiz", "quiz");
    await storage.writeBytesAtomic("media/a.png", new Uint8Array([1]));
    await saveSettings(storage, DEFAULT_SETTINGS);
    await saveSession(storage, GameSession.create(createDemoQuiz(), ["A", "B"]));
    const before = [...storage.files.keys()].toSorted();

    await clearSession(storage);

    expect([...storage.files.keys()].toSorted()).toEqual(
      before.filter((path) => path !== DATA_LAYOUT.session),
    );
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
