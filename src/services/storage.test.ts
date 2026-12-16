import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT, type WriteGuard } from "../contracts/storage";
import { createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { MemoryStorage } from "./memory";
import { redirectSavedSessionQuiz, saveSession, writeIfNewer } from "./persistence";
import { TauriStorage } from "./storage";

type Call = { command: string; args: Record<string, unknown> | undefined };

function recordingInvoke(result: (command: string, args?: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    try {
      return Promise.resolve(result(command, args) as T);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { calls, invoke };
}

describe("TauriStorage", () => {
  test("writeTextIfNewer calls the native locked compare-and-write", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    const wrote = await storage.writeTextIfNewer("quizzes\\demo.json", '{"savedAt":5}', 5, () => 0);
    expect(wrote).toBe(true);
    expect(calls).toEqual([
      {
        command: "write_text_if_newer",
        args: {
          path: "quizzes/demo.json",
          contents: '{"savedAt":5}',
          stamp: 5,
          guard: { kind: "saved_at" },
        },
      },
    ]);
  });

  test("forwards declarative guards and returns false when superseded", async () => {
    const { calls, invoke } = recordingInvoke(() => false);
    const storage = new TauriStorage(invoke);
    const guards: WriteGuard[] = [
      { kind: "session", generation: 100, sessionId: "s1", quizId: "q1" },
      { kind: "exact", expected: "current" },
    ];
    for (const guard of guards) {
      expect(await storage.writeTextIfNewer("session.json", "next", 200, () => 0, guard)).toBe(
        false,
      );
      expect(calls.at(-1)?.args?.guard).toEqual(guard);
    }
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.command === "write_text_if_newer")).toBe(true);
  });

  test("throws native IO errors without falling back to separate read and write calls", async () => {
    const { calls, invoke } = recordingInvoke(() => {
      throw new Error("disk full");
    });
    const storage = new TauriStorage(invoke);
    await expect(storage.writeTextIfNewer("settings.json", "{}", 10, () => 0)).rejects.toThrow(
      "disk full",
    );
    expect(calls.map((call) => call.command)).toEqual(["write_text_if_newer"]);
  });

  test("rejects unsafe paths before invoking native code", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    await expect(storage.writeTextIfNewer("../escape.json", "{}", 10, () => 0)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("persistence native guard wiring", () => {
  test("default writes use the savedAt guard", async () => {
    const storage = new MemoryStorage();
    let guard: WriteGuard | undefined;
    storage.writeTextIfNewer = async (_path, _contents, _stamp, _readStamp, nextGuard) => {
      guard = nextGuard;
      return false;
    };
    await writeIfNewer(storage, DATA_LAYOUT.settings, '{"savedAt":1}', 1);
    expect(guard).toEqual({ kind: "saved_at" });
  });

  test("session saves pass their generation and identity guard", async () => {
    const storage = new MemoryStorage();
    let guard: WriteGuard | undefined;
    storage.writeTextIfNewer = async (_path, _contents, _stamp, _readStamp, nextGuard) => {
      guard = nextGuard;
      return false;
    };
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    expect(await saveSession(storage, game, 100)).toBe(false);
    expect(guard).toEqual({
      kind: "session",
      generation: 100,
      sessionId: game.sessionId,
      quizId: game.quiz.id,
    });
  });

  test("session redirects pass the exact text they compared", async () => {
    const storage = new MemoryStorage();
    const original = JSON.stringify({
      schema: 1,
      checkpoint: { version: 1, sessionId: "s", quizId: "old", quizRevision: "a".repeat(64) },
      savedAt: 50,
    });
    await storage.writeTextAtomic(DATA_LAYOUT.session, original);
    let guard: WriteGuard | undefined;
    storage.writeTextIfNewer = async (_path, _contents, _stamp, _readStamp, nextGuard) => {
      guard = nextGuard;
      return false;
    };
    await redirectSavedSessionQuiz(storage, "old", "new");
    expect(guard).toEqual({ kind: "exact", expected: original });
  });
});
