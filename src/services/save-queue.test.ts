import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../contracts/storage";
import { createDemoQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { DEFAULT_SETTINGS, normalizeSettings } from "../core/settings";
import { MemoryStorage } from "./memory";
import { loadWorkspace, sessionQueue, settingsQueue, stampOf } from "./persistence";
import { createSaveQueue } from "./save-queue";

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
