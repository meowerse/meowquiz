import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT, type WriteGuard } from "../contracts/storage";
import { createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { MemoryStorage } from "./memory";
import { redirectSavedSessionQuiz, saveSession, stampOf, writeIfNewer } from "./persistence";
import { scoped } from "./scoped-storage";
import { TauriStorage } from "./storage";

type Call = { command: string; args: Record<string, unknown> | undefined };

function recordingInvoke(result: (command: string, args?: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const invoke = <T>(command: string, raw?: Record<string, unknown> | Uint8Array): Promise<T> => {
    const args = raw as Record<string, unknown> | undefined;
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
  test("moves file bytes as one raw frame, never a JSON number array", async () => {
    const { calls, invoke } = recordingInvoke((command) =>
      command === "read_bytes" ? new Uint8Array([7, 8]).buffer : null,
    );
    const storage = new TauriStorage(invoke);
    await storage.writeBytesAtomic("media\\q\\a.webm", new Uint8Array([1, 2]));
    const frame = calls[0]?.args as unknown as Uint8Array;
    const length = new DataView(frame.buffer).getUint32(0, true);
    expect(new TextDecoder().decode(frame.slice(4, 4 + length))).toBe("media/q/a.webm");
    expect(frame.slice(4 + length)).toEqual(new Uint8Array([1, 2]));
    expect(await storage.readBytes("media/q/a.webm")).toEqual(new Uint8Array([7, 8]));
  });

  test("writeTextIfNewer calls the native locked compare-and-write", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    const wrote = await storage.writeTextIfNewer(
      "quizzes\\demo.json",
      '{"savedAt":5}',
      5,
      stampOf,
      { kind: "saved_at" },
    );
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
    await expect(
      storage.writeTextIfNewer("settings.json", "{}", 10, stampOf, { kind: "saved_at" }),
    ).rejects.toThrow("disk full");
    expect(calls.map((call) => call.command)).toEqual(["write_text_if_newer"]);
  });

  test("rejects unsafe paths before invoking native code", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    await expect(
      storage.writeTextIfNewer("../escape.json", "{}", 10, stampOf, { kind: "saved_at" }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  test("writeTextIfAbsent and removeTextIfEqual call native locked primitives", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    expect(await storage.writeTextIfAbsent("quizzes\\demo.json", "{}")).toBe(true);
    expect(await storage.removeTextIfEqual("quizzes/demo.json", "{}")).toBe(true);
    expect(calls).toEqual([
      {
        command: "write_text_if_absent",
        args: { path: "quizzes/demo.json", contents: "{}" },
      },
      {
        command: "remove_text_if_equal",
        args: { path: "quizzes/demo.json", expected: "{}" },
      },
    ]);
    await expect(storage.writeTextIfAbsent("../escape.json", "{}")).rejects.toThrow();
    await expect(storage.removeTextIfEqual("../escape.json", "{}")).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  test("requires a matching guard instead of silently ignoring readStamp", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    const missingGuard = storage.writeTextIfNewer as unknown as (
      path: string,
      contents: string,
      stamp: number,
      readStamp: (text: string | null) => number,
    ) => Promise<boolean>;
    await expect(missingGuard.call(storage, "settings.json", "{}", 10, stampOf)).rejects.toThrow();
    await expect(
      storage.writeTextIfNewer("settings.json", "{}", 10, () => 0, { kind: "saved_at" }),
    ).rejects.toThrow();
    await expect(
      storage.writeTextIfNewer("session.json", "{}", 10, stampOf, {
        kind: "session",
        generation: 1,
        sessionId: "s",
        quizId: "q",
      }),
    ).rejects.toThrow();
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

  test("writeIfNewer forwards guards on the native path", async () => {
    const { calls, invoke } = recordingInvoke(() => true);
    const storage = new TauriStorage(invoke);
    const session = {
      kind: "session" as const,
      generation: 100,
      sessionId: "s1",
      quizId: "q1",
    };
    expect(await writeIfNewer(storage, DATA_LAYOUT.session, "{}", 100, () => 0, session)).toBe(
      true,
    );
    expect(calls[0]?.args?.guard).toEqual(session);
    expect(await writeIfNewer(storage, DATA_LAYOUT.session, "{}", 100)).toBe(true);
    expect(calls[1]?.args?.guard).toEqual({ kind: "saved_at" });
  });

  test("memory atomic create-if-absent and remove-if-equal primitives", async () => {
    const storage = new MemoryStorage();
    expect(await storage.writeTextIfAbsent("gc.json", "first")).toBe(true);
    expect(await storage.writeTextIfAbsent("gc.json", "second")).toBe(false);
    expect(await storage.readText("gc.json")).toBe("first");
    expect(await storage.removeTextIfEqual("gc.json", "second")).toBe(false);
    expect(await storage.readText("gc.json")).toBe("first");
    expect(await storage.removeTextIfEqual("gc.json", "first")).toBe(true);
    expect(await storage.readText("gc.json")).toBeNull();
    expect(await storage.removeTextIfEqual("gc.json", "first")).toBe(false);

    const root = new MemoryStorage();
    const space = scoped(root, "accounts/abc");
    expect(await space.writeTextIfAbsent("gc.json", "first")).toBe(true);
    expect(await root.readText("accounts/abc/gc.json")).toBe("first");
    expect(await space.removeTextIfEqual("gc.json", "first")).toBe(true);
    expect(await root.readText("accounts/abc/gc.json")).toBeNull();
  });

  test("writeIfNewer keeps readStamp callback semantics on fallback and browser/memory adapters", async () => {
    const fallback = new MemoryStorage();
    Object.defineProperty(fallback, "writeTextIfNewer", { value: undefined, configurable: true });
    expect(await writeIfNewer(fallback, DATA_LAYOUT.settings, '{"savedAt":5}', 10, () => 100)).toBe(
      false,
    );
    expect(await fallback.readText(DATA_LAYOUT.settings)).toBeNull();
    expect(await writeIfNewer(fallback, DATA_LAYOUT.settings, '{"savedAt":5}', 10, () => 0)).toBe(
      true,
    );
    expect(await fallback.readText(DATA_LAYOUT.settings)).toBe('{"savedAt":5}');

    const memory = new MemoryStorage();
    expect(await writeIfNewer(memory, DATA_LAYOUT.settings, '{"savedAt":20}', 20, () => 100)).toBe(
      false,
    );
    expect(await memory.readText(DATA_LAYOUT.settings)).toBeNull();
    expect(await writeIfNewer(memory, DATA_LAYOUT.settings, '{"savedAt":20}', 20, () => 0)).toBe(
      true,
    );
    expect(await memory.readText(DATA_LAYOUT.settings)).toBe('{"savedAt":20}');
  });
});
