import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../contracts/storage";
import { createBlankQuiz, createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { DEFAULT_SETTINGS, normalizeSettings } from "../core/settings";
import { MemoryStorage } from "./memory";
import {
  loadWorkspace,
  migrateLegacyJournal,
  saveSession,
  sessionQueue,
  sessionQuizPath,
  sessionQuizQuarantinePath,
  settingsJournal,
  settingsQueue,
  stampOf,
} from "./persistence";
import { createSaveQueue } from "./save-queue";
import { collectSessionSnapshots } from "./snapshot-gc";

/** A write the test releases by hand, so ordering and overlap are observable. */
function gate() {
  const waiting: (() => void)[] = [];
  return {
    wait: () => new Promise<void>((resolve) => waiting.push(resolve)),
    release: () => waiting.shift()?.(),
    get blocked() {
      return waiting.length;
    },
  };
}

describe("save queue", () => {
  test("writes never overlap, coalesce, and the final value is committed", async () => {
    const door = gate();
    const written: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const queue = createSaveQueue<number>({
      write: async (value) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await door.wait();
        written.push(value);
        inFlight -= 1;
      },
    });
    for (const value of [1, 2, 3, 4, 5]) queue.save(value);
    const flushed = queue.flush();
    while (door.blocked === 0) await Promise.resolve();
    door.release();
    while (door.blocked === 0) await Promise.resolve();
    door.release();
    expect(await flushed).toBe(true);
    expect(written).toEqual([1, 5]);
    expect(maxInFlight).toBe(1);
  });

  test("a failed write is reported, stays pending, and the retry commits it", async () => {
    let fail = true;
    const stored: number[] = [];
    const errors: unknown[] = [];
    let saved = 0;
    const queue = createSaveQueue<number>({
      write: async (value) => {
        if (fail) throw new Error("disk full");
        stored.push(value);
      },
      onError: (error) => errors.push(error),
      onSaved: () => (saved += 1),
    });
    queue.save(7);
    expect(await queue.flush()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(stored).toEqual([]);
    fail = false;
    expect(await queue.flush()).toBe(true);
    expect(stored).toEqual([7]);
    expect(saved).toBe(1);
  });

  test("a value saved after a failure replaces the failed one", async () => {
    let fail = true;
    const stored: number[] = [];
    const queue = createSaveQueue<number>({
      write: async (value) => {
        if (fail) throw new Error("x");
        stored.push(value);
      },
      onError: () => undefined,
    });
    queue.save(1);
    await queue.flush();
    fail = false;
    queue.save(2);
    expect(await queue.flush()).toBe(true);
    expect(stored).toEqual([2]);
  });

  test("the journal holds the newest unsaved value until it is committed", async () => {
    const door = gate();
    const held = new Map<number, number>();
    const queue = createSaveQueue<number>({
      write: async () => door.wait(),
      journal: {
        put: (stamp, value) => void held.set(stamp, value),
        clear: (stamp) => {
          for (const key of held.keys()) if (key <= stamp) held.delete(key);
        },
      },
    });
    queue.save(1);
    queue.save(2);
    expect([...held.values()]).toEqual([1, 2]);
    const flushed = queue.flush();
    while (door.blocked === 0) await Promise.resolve();
    door.release();
    while (door.blocked === 0) await Promise.resolve();
    door.release();
    await flushed;
    expect(held.size).toBe(0);
  });
});

const settings = (teamCount: number) => ({ ...DEFAULT_SETTINGS, teamCount });

describe("two tabs over one store", () => {
  test("a stale delayed write never overwrites a newer one", async () => {
    const storage = new MemoryStorage();
    const slowRead = gate();
    let writes = 0;
    const tabAStorage = Object.create(storage) as MemoryStorage;
    // Tab A's second stamp check runs only after tab B has committed.
    tabAStorage.writeTextIfNewer = async (...args) => {
      writes += 1;
      if (writes === 2) await slowRead.wait();
      return storage.writeTextIfNewer(...args);
    };
    let superseded = 0;
    const tabA = settingsQueue(tabAStorage, undefined, { onSuperseded: () => (superseded += 1) });
    const tabB = settingsQueue(storage, undefined);
    let tick = 1000;
    const realNow = Date.now;
    Date.now = () => tick++;
    try {
      tabA.save(settings(3));
      await tabA.flush();
      tabA.save(settings(4)); // stamped 1001, checked later
      tabB.save(settings(9)); // stamped 1002, newer
    } finally {
      Date.now = realNow;
    }
    await tabB.flush();
    while (slowRead.blocked === 0) await Promise.resolve();
    slowRead.release();
    await tabA.flush();
    const text = await storage.readText(DATA_LAYOUT.settings);
    expect(normalizeSettings(JSON.parse(text ?? "{}")).teamCount).toBe(9);
    expect(superseded).toBe(1);
  });

  test("a stored stamp from a faster clock does not block later saves once seeded", async () => {
    const storage = new MemoryStorage();
    await storage.writeTextAtomic(
      DATA_LAYOUT.settings,
      JSON.stringify({ ...DEFAULT_SETTINGS, savedAt: Date.now() + 10 ** 9 }),
    );
    const queue = settingsQueue(storage, undefined);
    queue.seed(stampOf(await storage.readText(DATA_LAYOUT.settings)));
    queue.save(settings(5));
    expect(await queue.flush()).toBe(true);
    const text = await storage.readText(DATA_LAYOUT.settings);
    expect(normalizeSettings(JSON.parse(text ?? "{}")).teamCount).toBe(5);
  });
});

describe("settings journal", () => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };

  test("a journaled value newer than the file is replayed on load, then dropped", async () => {
    const storage = new MemoryStorage();
    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextIfNewer = async () => {
      throw new Error("page died");
    };
    const queue = settingsQueue(failing, "local");
    queue.save({ ...DEFAULT_SETTINGS, teamCount: 11 });
    await queue.flush();
    expect(store.size).toBe(1);
    const workspace = await loadWorkspace(storage, "local");
    expect(workspace.settings.teamCount).toBe(11);
    expect(store.size).toBe(0);
    expect(
      normalizeSettings(JSON.parse((await storage.readText(DATA_LAYOUT.settings)) ?? "{}"))
        .teamCount,
    ).toBe(11);
  });

  test("another scope's journal is never replayed", async () => {
    const storage = new MemoryStorage();
    store.set(
      "meowquiz:journal:acct",
      JSON.stringify({ stamp: 5, text: JSON.stringify({ teamCount: 12 }) }),
    );
    const workspace = await loadWorkspace(storage, "local");
    expect(workspace.settings.teamCount).toBe(DEFAULT_SETTINGS.teamCount);
    store.clear();
  });

  test("a journaled session is replayed with its snapshot and score, then dropped", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextAtomic = async () => {
      throw new Error("page died before snapshot");
    };
    failing.writeTextIfNewer = async () => {
      throw new Error("page died before checkpoint");
    };
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 1);
    game.resolve(true);
    const queue = sessionQueue(failing, {}, "local");
    queue.save(game);
    expect(await queue.flush()).toBe(false);
    expect(store.size).toBe(1);
    expect(await storage.readText(DATA_LAYOUT.session)).toBeNull();
    expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toEqual([]);

    const workspace = await loadWorkspace(storage, "local");
    expect(workspace.session?.teams[0]?.score).toBe(game.teams[0]?.score);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toHaveLength(1);
    expect(await storage.readText(DATA_LAYOUT.session)).toContain('"checkpoint"');
    expect(store.size).toBe(0);
  });

  test("a journaled session delete is replayed as a tombstone", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const queue = sessionQueue(storage, {}, "local");
    queue.save(GameSession.create(createDemoQuiz(), ["A", "B"]));
    expect(await queue.flush()).toBe(true);
    expect(store.size).toBe(0);

    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextIfNewer = async () => {
      throw new Error("page died before tombstone");
    };
    const deleting = sessionQueue(failing, {}, "local");
    deleting.seed(stampOf(await storage.readText(DATA_LAYOUT.session)));
    deleting.save(null);
    expect(await deleting.flush()).toBe(false);
    expect(store.size).toBe(1);

    expect((await loadWorkspace(storage, "local")).session).toBeNull();
    expect(JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "null")).toMatchObject({
      deleted: true,
    });
    expect(store.size).toBe(0);
  });

  test("a failed session replay rejects, keeps the journal, and leaves disk intact", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 100)).toBe(true);
    const diskBefore = await storage.readText(DATA_LAYOUT.session);
    const snapshotsBefore = await storage.list(DATA_LAYOUT.sessionQuiz);

    const journaling = Object.create(storage) as MemoryStorage;
    journaling.writeTextIfNewer = async () => {
      throw new Error("page died");
    };
    const realNow = Date.now;
    Date.now = () => 200;
    try {
      const queue = sessionQueue(journaling, {}, "replay-fail");
      queue.save(game);
      expect(await queue.flush()).toBe(false);
    } finally {
      Date.now = realNow;
    }
    const key = "meowquiz:journal:replay-fail:session";
    const journalBefore = store.get(key);
    expect(journalBefore).toBeTruthy();

    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextIfNewer = async () => {
      throw new Error("replay checkpoint failed");
    };
    await expect(loadWorkspace(failing, "replay-fail")).rejects.toThrow("replay checkpoint failed");
    expect(store.get(key)).toBe(journalBefore);
    expect(await storage.readText(DATA_LAYOUT.session)).toBe(diskBefore);
    expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toEqual(snapshotsBefore);

    const workspace = await loadWorkspace(storage, "replay-fail");
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(store.has(key)).toBe(false);
  });

  test("an equal-stamp checkpoint repairs a corrupt snapshot from the journal before clearing it", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 300)).toBe(true);
    const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: { quizRevision: string };
    };
    const revision = raw.checkpoint.quizRevision;
    const snapshotPath = sessionQuizPath(revision);
    const goodSnapshot = await storage.readText(snapshotPath);
    expect(goodSnapshot).toBeTruthy();

    const journaling = Object.create(storage) as MemoryStorage;
    journaling.writeTextIfNewer = async () => {
      throw new Error("journal only");
    };
    const realNow = Date.now;
    Date.now = () => 300;
    try {
      const queue = sessionQueue(journaling, {}, "equal");
      queue.save(game);
      expect(await queue.flush()).toBe(false);
    } finally {
      Date.now = realNow;
    }
    const key = "meowquiz:journal:equal:session";
    expect(store.get(key)).toBeTruthy();

    await storage.writeTextAtomic(
      snapshotPath,
      JSON.stringify({ schema: 1, revision, quiz: { title: "broken" } }),
    );
    const workspace = await loadWorkspace(storage, "equal");
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.readText(snapshotPath)).toBe(goodSnapshot);
    expect(store.has(key)).toBe(false);
  });

  async function equalStampJournal(storage: MemoryStorage, game: GameSession, scope: string) {
    const journaling = Object.create(storage) as MemoryStorage;
    journaling.writeTextIfNewer = async () => {
      throw new Error("journal only");
    };
    const realNow = Date.now;
    Date.now = () => 300;
    try {
      const queue = sessionQueue(journaling, {}, scope);
      queue.save(game);
      expect(await queue.flush()).toBe(false);
    } finally {
      Date.now = realNow;
    }
    expect(store.get(`meowquiz:journal:${scope}:session`)).toBeTruthy();
  }

  test("an equal-stamp checkpoint with a missing snapshot is repaired from the journal", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 300)).toBe(true);
    const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: { quizRevision: string };
    };
    await equalStampJournal(storage, game, "equal-missing");
    await storage.remove(sessionQuizPath(raw.checkpoint.quizRevision));

    const workspace = await loadWorkspace(storage, "equal-missing");
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.readText(sessionQuizPath(raw.checkpoint.quizRevision))).toBeTruthy();
    expect(store.has("meowquiz:journal:equal-missing:session")).toBe(false);
  });

  test("an equal-stamp checkpoint with a valid quarantine snapshot skips repair and clears the journal", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 300)).toBe(true);
    const storedBefore = await storage.readText(DATA_LAYOUT.session);
    const raw = JSON.parse(storedBefore ?? "{}") as { checkpoint: { quizRevision: string } };
    const revision = raw.checkpoint.quizRevision;
    const primaryPath = sessionQuizPath(revision);
    const quarantinePath = sessionQuizQuarantinePath(revision);
    const snapshot = await storage.readText(primaryPath);
    expect(snapshot).toBeTruthy();
    await equalStampJournal(storage, game, "equal-quarantine");
    await storage.writeTextAtomic(quarantinePath, snapshot ?? "");
    await storage.remove(primaryPath);

    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextIfNewer = async () => {
      throw new Error("healthy checkpoint must not repair");
    };
    failing.writeTextAtomic = async () => {
      throw new Error("healthy checkpoint must not repair");
    };
    const workspace = await loadWorkspace(failing, "equal-quarantine");
    expect(workspace.session?.sessionId).toBe(game.sessionId);
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.readText(DATA_LAYOUT.session)).toBe(storedBefore);
    expect(await storage.readText(primaryPath)).toBeNull();
    expect(store.has("meowquiz:journal:equal-quarantine:session")).toBe(false);
  });

  test("a healthy quarantine-backed checkpoint ignores a lower-stamp mismatched journal", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const quiz = createBlankQuiz("Same quiz");
    const game = GameSession.create(quiz, ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 300)).toBe(true);
    const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: { quizRevision: string };
    };
    const primaryPath = sessionQuizPath(raw.checkpoint.quizRevision);
    const quarantinePath = sessionQuizQuarantinePath(raw.checkpoint.quizRevision);
    const snapshot = await storage.readText(primaryPath);
    expect(snapshot).toBeTruthy();
    await storage.writeTextAtomic(quarantinePath, snapshot ?? "");
    await storage.remove(primaryPath);
    const changed = GameSession.create(
      { ...quiz, title: "Changed content" },
      ["A", "B"],
      game.sessionId,
    );
    store.set(
      "meowquiz:journal:lower-quarantine:session",
      JSON.stringify({ stamp: 200, state: changed.toState() }),
    );

    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextIfNewer = async () => {
      throw new Error("healthy checkpoint must not repair");
    };
    failing.writeTextAtomic = async () => {
      throw new Error("healthy checkpoint must not repair");
    };
    const workspace = await loadWorkspace(failing, "lower-quarantine");
    expect(workspace.session?.sessionId).toBe(game.sessionId);
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(store.has("meowquiz:journal:lower-quarantine:session")).toBe(false);
  });

  test("an equal-stamp checkpoint with corrupt session fields is repaired from the journal", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 300)).toBe(true);
    const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: Record<string, unknown>;
    };
    await equalStampJournal(storage, game, "equal-corrupt");
    // Snapshot stays valid; only the checkpoint's session fields are corrupt.
    raw.checkpoint["teams"] = [];
    await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(raw));

    const workspace = await loadWorkspace(storage, "equal-corrupt");
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    const repaired = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: { teams?: unknown[] };
      savedAt?: number;
    };
    expect(repaired.checkpoint.teams).toHaveLength(2);
    expect(repaired.savedAt).toBeGreaterThan(300);
    expect(store.has("meowquiz:journal:equal-corrupt:session")).toBe(false);
  });

  test("a committed equal-stamp repair keeps the journal retryable when its snapshot repair fails", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 300)).toBe(true);
    const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: { quizRevision: string };
    };
    const snapshotPath = sessionQuizPath(raw.checkpoint.quizRevision);
    await equalStampJournal(storage, game, "repair-retry-journal");
    await storage.remove(snapshotPath);

    const gated = Object.create(storage) as MemoryStorage;
    const writeAtomic = storage.writeTextAtomic.bind(storage);
    const writeIfNewer = storage.writeTextIfNewer.bind(storage);
    let failRepair = false;
    let firstSessionWrite = true;
    gated.writeTextAtomic = async (path, text) => {
      if (failRepair && path === snapshotPath) throw new Error("repair disk full");
      return writeAtomic(path, text);
    };
    gated.writeTextIfNewer = async (path, text, stamp, readStamp, guard) => {
      if (path === DATA_LAYOUT.session && firstSessionWrite) {
        firstSessionWrite = false;
        await storage.remove(snapshotPath);
        const wrote = await writeIfNewer(path, text, stamp, readStamp, guard);
        failRepair = true;
        return wrote;
      }
      return writeIfNewer(path, text, stamp, readStamp, guard);
    };

    await expect(loadWorkspace(gated, "repair-retry-journal")).rejects.toThrow("repair disk full");
    const committedText = await storage.readText(DATA_LAYOUT.session);
    expect(stampOf(committedText)).toBe(301);
    expect(await storage.readText(snapshotPath)).toBeNull();
    const key = "meowquiz:journal:repair-retry-journal:session";
    expect(store.has(key)).toBe(true);

    const failingRetry = Object.create(storage) as MemoryStorage;
    failingRetry.writeTextAtomic = async (path, text) => {
      if (path === snapshotPath) throw new Error("repair still full");
      return writeAtomic(path, text);
    };
    await expect(loadWorkspace(failingRetry, "repair-retry-journal")).rejects.toThrow(
      "repair still full",
    );
    expect(store.has(key)).toBe(true);
    expect(stampOf(await storage.readText(DATA_LAYOUT.session))).toBe(301);

    const workspace = await loadWorkspace(storage, "repair-retry-journal");
    expect(workspace.session?.sessionId).toBe(game.sessionId);
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.readText(DATA_LAYOUT.session)).toBe(committedText);
    expect(await storage.readText(snapshotPath)).toBeTruthy();
    expect(store.has(key)).toBe(false);
  });

  test("a pending session journal recovers its snapshot and score after expired GC deletes the orphan", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    expect(await saveSession(storage, game, 100)).toBe(true);
    const raw = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "{}") as {
      checkpoint: { quizRevision: string };
    };
    const revision = raw.checkpoint.quizRevision;
    const snapshotPath = sessionQuizPath(revision);
    await storage.remove(DATA_LAYOUT.session);
    expect(await storage.readText(DATA_LAYOUT.session)).toBeNull();

    const journaling = Object.create(storage) as MemoryStorage;
    journaling.writeTextIfNewer = async () => {
      throw new Error("journal only");
    };
    const realNow = Date.now;
    Date.now = () => 300;
    try {
      const queue = sessionQueue(journaling, {}, "gc-journal");
      queue.save(game);
      expect(await queue.flush()).toBe(false);
    } finally {
      Date.now = realNow;
    }
    const key = "meowquiz:journal:gc-journal:session";
    expect(store.has(key)).toBe(true);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );

    const collected = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
    expect(collected.deleted).toEqual([revision]);
    expect(await storage.readText(snapshotPath)).toBeNull();
    expect(await storage.list(DATA_LAYOUT.sessionQuizQuarantine)).toEqual([]);

    const workspace = await loadWorkspace(storage, "gc-journal");
    expect(workspace.session?.sessionId).toBe(game.sessionId);
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.readText(snapshotPath)).toBeTruthy();
    expect(await storage.readText(DATA_LAYOUT.session)).toContain(revision);
    expect(store.has(key)).toBe(false);
    expect((await loadWorkspace(storage)).session?.teams[0]?.score).toBe(100);
  });

  test("an equal-stamp legacy session with corrupt fields is repaired from the journal", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const game = GameSession.create(createDemoQuiz(), ["A", "B"]);
    game.openQuestion(0, 0);
    game.resolve(true);
    const legacy = { ...game.toState(0), savedAt: 300 };
    await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(legacy));
    await equalStampJournal(storage, game, "equal-legacy");
    legacy.teams = [];
    await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(legacy));

    const workspace = await loadWorkspace(storage, "equal-legacy");
    expect(workspace.session?.teams[0]?.score).toBe(100);
    expect(workspace.session?.answeredCount).toBe(1);
    expect(await storage.readText(DATA_LAYOUT.session)).toContain('"checkpoint"');
    expect(store.has("meowquiz:journal:equal-legacy:session")).toBe(false);
  });

  test("a legacy raw-sub settings journal migrates to the hashed scope on load", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const sub = "acct_alice";
    const k = "a".repeat(32);
    await storage.writeTextAtomic(
      DATA_LAYOUT.settings,
      JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 2, savedAt: 50 }),
    );
    store.set(
      `meowquiz:journal:${sub}`,
      JSON.stringify({
        stamp: 100,
        text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 9 }),
      }),
    );
    store.set(
      "meowquiz:journal:local",
      JSON.stringify({
        stamp: 100,
        text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 7 }),
      }),
    );

    const workspace = await loadWorkspace(storage, k, sub);
    expect(workspace.settings.teamCount).toBe(9);
    expect(store.has(`meowquiz:journal:${sub}`)).toBe(false);
    expect(store.has(`meowquiz:journal:${k}`)).toBe(false);
    const local = JSON.parse(store.get("meowquiz:journal:local") ?? "{}") as { text: string };
    expect(local.text).toContain('"teamCount":7');
    expect(
      normalizeSettings(JSON.parse((await storage.readText(DATA_LAYOUT.settings)) ?? "{}"))
        .teamCount,
    ).toBe(9);
  });

  test("legacy journal migration keeps the newer entry and removes the legacy key", () => {
    store.clear();
    const sub = "acct_alice";
    const k = "b".repeat(32);
    settingsJournal(k).put(200, { ...DEFAULT_SETTINGS, teamCount: 6 });
    store.set(
      `meowquiz:journal:${sub}`,
      JSON.stringify({
        stamp: 100,
        text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 9 }),
      }),
    );
    migrateLegacyJournal(k, sub);
    expect(store.has(`meowquiz:journal:${sub}`)).toBe(false);
    expect(JSON.parse(store.get(`meowquiz:journal:${k}`) ?? "{}")).toMatchObject({ stamp: 200 });

    settingsJournal(k).put(200, { ...DEFAULT_SETTINGS, teamCount: 6 });
    store.set(
      `meowquiz:journal:${sub}`,
      JSON.stringify({
        stamp: 300,
        text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 8 }),
      }),
    );
    migrateLegacyJournal(k, sub);
    expect(store.has(`meowquiz:journal:${sub}`)).toBe(false);
    const moved = JSON.parse(store.get(`meowquiz:journal:${k}`) ?? "{}") as {
      stamp: number;
      text: string;
    };
    expect(moved.stamp).toBe(300);
    expect(moved.text).toContain('"teamCount":8');
  });

  test("a stale journaled deletion does not tombstone a newer concurrent save", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const older = GameSession.create(createDemoQuiz(), ["Old", "B"]);
    await saveSession(storage, older, 100);
    const newer = GameSession.create(createDemoQuiz(), ["New", "B"]);
    newer.openQuestion(0, 0);
    newer.resolve(true);
    store.set("meowquiz:journal:race-del:session", JSON.stringify({ stamp: 150, deleted: true }));

    const racing = Object.create(storage) as MemoryStorage;
    const realWriteIfNewer = storage.writeTextIfNewer.bind(storage);
    let raced = false;
    racing.writeTextIfNewer = async (...args) => {
      if (!raced && args[0] === DATA_LAYOUT.session) {
        raced = true;
        expect(await saveSession(storage, newer, 200)).toBe(true);
      }
      return realWriteIfNewer(...args);
    };
    const workspace = await loadWorkspace(racing, "race-del");
    expect(workspace.session?.sessionId).toBe(newer.sessionId);
    expect(workspace.session?.teams[0]?.score).toBe(100);
    const disk = JSON.parse((await storage.readText(DATA_LAYOUT.session)) ?? "null") as {
      deleted?: boolean;
      savedAt?: number;
    };
    expect(disk.deleted).not.toBe(true);
    expect(disk.savedAt).toBe(200);
    expect(store.has("meowquiz:journal:race-del:session")).toBe(false);
  });

  test("journal stamp checks do not parse the full stored payload", () => {
    store.clear();
    const journal = settingsJournal("no-parse");
    const realParse = JSON.parse;
    let parses = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parses += 1;
      return realParse(...args);
    }) as typeof JSON.parse;
    try {
      journal.put(10, { ...DEFAULT_SETTINGS, teamCount: 5 });
      journal.put(20, { ...DEFAULT_SETTINGS, teamCount: 6 });
      journal.put(15, { ...DEFAULT_SETTINGS, teamCount: 7 });
      journal.clear(20);
    } finally {
      JSON.parse = realParse;
    }
    expect(parses).toBe(0);
    expect(store.size).toBe(0);
  });

  test("journal keys encode scopes and cannot collide on separators", () => {
    store.clear();
    settingsJournal("a:b").put(10, { ...DEFAULT_SETTINGS, teamCount: 7 });
    settingsJournal("a").put(10, { ...DEFAULT_SETTINGS, teamCount: 8 });
    const keys = [...store.keys()].filter((key) => key.startsWith("meowquiz:journal:"));
    expect(keys).toContain("meowquiz:journal:a%3Ab");
    expect(keys).toContain("meowquiz:journal:a");
    expect(keys).not.toContain("meowquiz:journal:a:session");
    expect(JSON.parse(store.get("meowquiz:journal:a%3Ab") ?? "{}").text).toContain('"teamCount":7');
  });

  test("an older tab's journal write never replaces a newer pending entry", async () => {
    store.clear();
    const storage = new MemoryStorage();
    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextIfNewer = async () => {
      throw new Error("disk busy");
    };
    const realNow = Date.now;
    let tick = 1100;
    Date.now = () => tick;
    try {
      const newer = sessionQueue(failing, {}, "local");
      const older = sessionQueue(failing, {}, "local");
      const newerGame = GameSession.create(createDemoQuiz(), ["Newer", "B"]);
      const olderGame = GameSession.create(createDemoQuiz(), ["Older", "B"]);
      newer.save(newerGame);
      await newer.flush();
      tick = 1050;
      older.save(olderGame);
      await older.flush();
    } finally {
      Date.now = realNow;
    }
    const held = JSON.parse(store.get("meowquiz:journal:local:session") ?? "{}") as {
      stamp: number;
    };
    expect(held.stamp).toBe(1100);
    const workspace = await loadWorkspace(storage, "local");
    expect(workspace.session?.teams[0]?.name).toBe("Newer");
  });
});
