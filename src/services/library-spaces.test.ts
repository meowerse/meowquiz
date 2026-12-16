import { describe, expect, test } from "bun:test";
import { strFromU8, unzipSync, zipSync } from "fflate";
import { createBlankQuiz } from "../core/quiz";
import { isQuizId, makeId } from "../core/ids";
import { QuizLibrary } from "./library";
import { exportBackup, restoreBackup } from "./backup";
import { createHttpApi, fetchSession, postLogout } from "./library-api";
import {
  activateSpace,
  bootSession,
  setPendingLogout,
  exportCloudLibrary,
  importToCloud,
  inCloudIds,
  keepIndependentCopies,
  lockedSummary,
  lockSpace,
  readDevice,
  removeSpace,
} from "./library-spaces";
import { migrateLegacyData } from "./legacy";
import { MemoryStorage } from "./memory";
import { accountKey, accountRoot, scoped } from "./scoped-storage";
import { loadStorageStats } from "./stats";
import type { SyncEngine } from "./library-sync";
import { contentHash } from "../core/content-hash";

const UID = `q_${"a".repeat(32)}`;
const bytes = (...v: number[]): Uint8Array => new Uint8Array(v);

// Simulate an IndexedDB-backed device for independent copy tests.
class TestDevice extends MemoryStorage {
  override async info() {
    return { ...(await super.info()), volatile: false };
  }
}

async function cloudSpace(root: MemoryStorage, k: string) {
  const space = scoped(root, accountRoot(k));
  const lib = new QuizLibrary(space, { stableIds: true, mintId: () => UID });
  const quiz = createBlankQuiz("Облако");
  const theme = quiz.themes[0];
  if (theme)
    theme.questions[0] = {
      type: "text",
      text: "вопрос [[img:aaaaaaaaaaaaaaaaaaaaaaaa.png|m]]",
      answer: "a",
    };
  await space.writeBytesAtomic(`media/${UID}/aaaaaaaaaaaaaaaaaaaaaaaa.png`, bytes(1, 2, 3));
  await lib.save(quiz);
  await space.writeTextAtomic("session.json", '{"saved":"game"}');
  await space.writeTextAtomic("sync.json", '{"v":1}');
  return { space, lib };
}

describe("QuizLibrary stable ids (C38)", () => {
  test("makeId(uid) is the uid; a save keeps the file name across title changes and never collides", async () => {
    expect(makeId(UID)).toBe(UID);
    const seen: string[] = [];
    const lib = new QuizLibrary(new MemoryStorage(), {
      stableIds: true,
      mintId: () => UID,
      onChange: (id) => seen.push(id),
    });
    const first = await lib.save(createBlankQuiz("Один"));
    expect(first.id).toBe(UID);
    const renamed = await lib.save({ ...first.quiz, title: "Два" }, UID);
    expect(renamed.id).toBe(UID);
    expect(renamed.quiz.title).toBe("Два");
    expect((await lib.list()).map((q) => q.id)).toEqual([UID]);
    await lib.remove(UID);
    expect(seen).toEqual([UID, UID, UID]);
  });

  test("without the option the root library also uses fresh immutable ids, independent of title", async () => {
    const lib = new QuizLibrary(new MemoryStorage());
    const a = await lib.save(createBlankQuiz("Игра"));
    const b = await lib.save(createBlankQuiz("Игра"));
    expect([a.quiz.title, b.quiz.title]).toEqual(["Игра", "Игра"]);
    expect(a.id).not.toBe(b.id);
    expect(isQuizId(a.id)).toBe(true);
    expect(isQuizId(b.id)).toBe(true);
  });
});

describe("account space is invisible to device features (C14)", () => {
  test("backup, restore, legacy import and stats never see accounts/", async () => {
    const root = new MemoryStorage();
    await new QuizLibrary(root).save(createBlankQuiz("Локальная"));
    await cloudSpace(root, "k1");
    await lockSpace(root, "k1");
    const backup = await exportBackup(root);
    const names = Object.keys(unzipSync(backup.bytes));
    expect(names.some((n) => n.includes("accounts") || n.includes(UID))).toBe(false);
    // a hostile archive that names accounts/ is refused: restore never writes there
    const manifest = {
      format: "meowquiz.backup",
      format_version: 1,
      created_at: "x",
      files: [`accounts/k1/sync.json`],
    };
    const evil = zipSync({
      "backup.json": new TextEncoder().encode(JSON.stringify(manifest)),
      "accounts/k1/sync.json": bytes(1),
    });
    await expect(restoreBackup(new MemoryStorage(), evil)).rejects.toThrow();
    const before = [...root.files.keys()].filter((k) => k.startsWith("accounts/")).toSorted();
    await migrateLegacyData(root);
    expect([...root.files.keys()].filter((k) => k.startsWith("accounts/")).toSorted()).toEqual(
      before,
    );
    const stats = await loadStorageStats(root);
    expect(stats.totalFiles).toBe(1); // only the local quiz
  });
});

describe("spaces, sign-out policy (2.9)", () => {
  test("lock hides the space, the same sub unlocks it, another account sees counts only, remove deletes everything", async () => {
    const root = new MemoryStorage();
    await new QuizLibrary(root).save(createBlankQuiz("Локальная"));
    const k = await accountKey("acct_alice");
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    await cloudSpace(root, k);
    await activateSpace(root, k);
    expect((await readDevice(root)).active).toBe(k);
    await lockSpace(root, k);
    expect(await readDevice(root)).toMatchObject({ active: null, locked: [k] });
    const summary = await lockedSummary(root);
    expect(summary.spaces).toBe(1);
    expect(summary.quizzes).toBe(1);
    expect(JSON.stringify(summary)).not.toContain("Облако");
    expect((await new QuizLibrary(root).list()).map((q) => q.title)).toEqual(["Локальная"]); // device space untouched
    await activateSpace(root, k);
    expect((await readDevice(root)).locked).toEqual([]);
    await removeSpace(root, k);
    expect([...root.files.keys()].filter((p) => p.startsWith(`accounts/${k}`))).toEqual([]);
    expect(await new QuizLibrary(root).list()).toHaveLength(1);
  });

  test("keep independent copy: a fresh immutable local id with its images and no link", async () => {
    const root = new TestDevice();
    const { space } = await cloudSpace(root, "k1");
    const [id] = await keepIndependentCopies(root, space, [{ uid: UID, kind: "new" }], "k1");
    expect(id).toBeDefined();
    expect(isQuizId(id ?? "")).toBe(true);
    const localId = id ?? "";
    expect(await root.readBytes(`media/${localId}/aaaaaaaaaaaaaaaaaaaaaaaa.png`)).toEqual(
      bytes(1, 2, 3),
    );
    expect(await root.list("media")).toEqual([localId]); // the uid staging folder is gone
    expect(await root.readText(`quizzes/${localId}.json`)).not.toContain(UID);
  });

  test("export cloud library is a normal .mquiz: fresh local ids, no uid, no sidecar", async () => {
    const root = new MemoryStorage();
    const { space } = await cloudSpace(root, "k1");
    const out = await exportCloudLibrary(space);
    const files = unzipSync(out.bytes);
    const names = Object.keys(files).toSorted();
    const quizName = names.find((name) => name.startsWith("quizzes/"));
    const exportedId = quizName?.slice("quizzes/".length, -".json".length) ?? "";
    expect(isQuizId(exportedId)).toBe(true);
    expect(names).toContain(`media/${exportedId}/aaaaaaaaaaaaaaaaaaaaaaaa.png`);
    expect(names.join()).not.toContain(UID);
    expect(names.join()).not.toContain("sync.json");
    expect(strFromU8(files["backup.json"] ?? new Uint8Array())).not.toContain(UID);
    const fresh = new MemoryStorage();
    await restoreBackup(fresh, out.bytes);
    const restored = await new QuizLibrary(fresh).list();
    expect(restored.map((q) => q.id)).toEqual([exportedId]);
    expect(restored[0]?.title).toBe("Облако");
  });
});

const as = (status: number) =>
  fetchSession(async () => new Response(status === 200 ? '{"sub":"s"}' : "{}", { status }));

const respond = (status: number, body?: unknown, headers: Record<string, string> = {}): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

describe("http api + session", () => {
  test("mutations carry x-mq-csrf; errors map to codes; 5xx without a body backs off", async () => {
    const seen: { url: string; method: string; csrf: string | null }[] = [];
    const queue = [
      respond(200, { head: { uid: UID, rev: 1 } }),
      respond(409, { code: "CONFLICT", head: { uid: UID, rev: 2 } }),
      respond(503, undefined, { "retry-after": "7" }),
    ];
    const api = createHttpApi(async (url, init) => {
      seen.push({
        url,
        method: init?.method ?? "GET",
        csrf: new Headers(init?.headers).get("x-mq-csrf"),
      });
      const next = queue.shift();
      if (!next) throw new Error("offline");
      return next;
    });
    expect((await api.put(UID, "g", { baseRev: 0, hash: "h", doc: {} })).ok).toBe(true);
    const conflict = await api.del(UID, 1, "g");
    expect(!conflict.ok && conflict.code).toBe("CONFLICT");
    const busy = await api.changes({ since: 0, gen: "g" });
    expect(!busy.ok && busy.code === "RETRY_LATER" && busy.retryAfter).toBe(7);
    const down = await api.revisions(UID);
    expect(!down.ok && down.code).toBe("NETWORK");
    expect(seen.map((s) => s.csrf)).toEqual(["1", "1", null, null]);
    expect(seen[1]?.url).toBe(`/api/library/v1/quizzes/${UID}?baseRev=1&gen=g`);
  });

  test("session states: 401 out, 410 gone, 503 and network offline", async () => {
    expect((await as(200)).state).toBe("in");
    expect((await as(401)).state).toBe("out");
    expect((await as(410)).state).toBe("gone");
    expect((await as(503)).state).toBe("offline");
    expect((await as(403)).state).toBe("preview"); // PREVIEW_ONLY is not "offline"
    expect(
      (
        await fetchSession(async () => {
          throw new Error("x");
        })
      ).state,
    ).toBe("offline");
    expect(
      await postLogout(async () => {
        throw new Error("x");
      }),
    ).toBe(false);
  });
});

const inSession = async (): Promise<{ state: string }> => ({ state: "in" });
const logoutResult = async (ok: boolean): Promise<boolean> => ok;

describe("review fixes", () => {
  test("a failed queued logout keeps the live cookie from unlocking anything (I-4)", async () => {
    const root = new MemoryStorage();
    await setPendingLogout(root, true);
    const failed = await bootSession(root, () => logoutResult(false), inSession);
    expect(failed.session.state).toBe("out");
    expect(failed.dev.pendingLogout).toBe(true);
    const done = await bootSession(root, () => logoutResult(true), inSession);
    expect(done.dev.pendingLogout).toBeUndefined();
    expect(done.session.state).toBe("in");
  });

  test("keep independent copy never drops a corrupt or non-uid file (C-2)", async () => {
    const root = new TestDevice();
    const space = scoped(root, accountRoot("k"));
    await space.writeTextAtomic("quizzes/broken.json", "{not json");
    expect(
      await keepIndependentCopies(
        root,
        space,
        [{ uid: "broken", kind: "invalid", filename: "broken.json" }],
        "k",
      ),
    ).toEqual(["recovered-broken"]);
    expect(await root.readText("quizzes/recovered-broken.json")).toBe("{not json");
  });

  test("missing sources and volatile copies cannot authorize removing the cloud cache", async () => {
    const root = new TestDevice();
    const { space } = await cloudSpace(root, "k1");
    const saved = { uid: UID, kind: "new" } as const;
    await expect(
      keepIndependentCopies(new MemoryStorage(), space, [saved], "k1"),
    ).rejects.toThrow();
    await expect(
      keepIndependentCopies(
        root,
        space,
        [saved, { uid: "gone", kind: "invalid", filename: "gone.JSON" }],
        "k1",
      ),
    ).rejects.toThrow();
    await expect(
      keepIndependentCopies(root, space, [{ uid: "", kind: "draft" }], "k1"),
    ).rejects.toThrow();
    expect(await space.readText(`quizzes/${UID}.json`)).not.toBeNull();
  });
});

async function setup() {
  const root = new MemoryStorage();
  const space = scoped(root, accountRoot("k"));
  const saved = await new QuizLibrary(root).save(createBlankQuiz("Local"));
  const moves: string[] = [];
  const entries: Record<string, { baseHash: string }> = {};
  const engine = {
    syncState: { entries },
    userLibrary: () => new QuizLibrary(space, { stableIds: true }),
    recordMove: async (uid: string) => void moves.push(uid),
  } as unknown as SyncEngine;
  return { root, space, saved, engine, moves, entries };
}

describe("import copy (design 5.1)", () => {
  test("default copies: the original stays and no removal is recorded", async () => {
    const { root, space, saved, engine, moves } = await setup();
    const uids = await importToCloud({
      root,
      space,
      engine,
      localIds: [saved.id],
      removeOriginal: false,
    });
    expect(uids).toHaveLength(1);
    expect(await new QuizLibrary(root).load(saved.id)).not.toBeNull();
    expect(await new QuizLibrary(space, { stableIds: true }).load(uids[0] ?? "")).not.toBeNull();
    expect(moves).toEqual([]);
  });

  test("removeOriginal only records a move (removal waits for the push ack); empty selection is a no-op", async () => {
    const { root, space, saved, engine, moves } = await setup();
    expect(
      await importToCloud({ root, space, engine, localIds: [], removeOriginal: true }),
    ).toEqual([]);
    const uids = await importToCloud({
      root,
      space,
      engine,
      localIds: [saved.id],
      removeOriginal: true,
    });
    expect(moves).toEqual(uids);
    expect(await new QuizLibrary(root).load(saved.id)).not.toBeNull();
  });

  test("a quiz equal to a synced head links instead of duplicating and shows as In cloud", async () => {
    const { root, space, saved, engine, entries } = await setup();
    entries["q_x"] = { baseHash: await contentHash(saved.quiz) };
    expect([...(await inCloudIds(root, engine))]).toEqual([saved.id]);
    const uids = await importToCloud({
      root,
      space,
      engine,
      localIds: [saved.id],
      removeOriginal: false,
    });
    expect(uids).toEqual(["q_x"]);
    expect(await new QuizLibrary(root).load(saved.id)).not.toBeNull();
  });
});

test("removing an account space also clears its editor drafts", async () => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
  const { editorDrafts } = await import("./editor-drafts");
  const quiz = createBlankQuiz("Draft");
  const k = await accountKey("acct_alice");
  const bob = await accountKey("acct_bob");
  editorDrafts(k).put("uid", { quiz, revision: "r", savedAt: 1, mediaId: "uid" });
  editorDrafts(bob).put("uid", { quiz, revision: "r", savedAt: 2, mediaId: "uid" });
  await removeSpace(new MemoryStorage(), k);
  expect(editorDrafts(k).read("uid")).toBeNull();
  expect(editorDrafts(bob).read("uid")).not.toBeNull();
});

test("removing an account space clears its hashed and legacy raw-sub journals, keeping device and other accounts", async () => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
  const { DEFAULT_SETTINGS } = await import("../core/settings");
  const root = new MemoryStorage();
  const k = await accountKey("acct_alice");
  const bob = await accountKey("acct_bob");
  await root.writeTextAtomic(
    `${accountRoot(k)}/sync.json`,
    JSON.stringify({ v: 1, sub: "acct_alice" }),
  );
  await root.writeTextAtomic(
    `${accountRoot(bob)}/sync.json`,
    JSON.stringify({ v: 1, sub: "acct_bob" }),
  );
  const put = (scope: string, stamp: number) => {
    const prefix = `meowquiz:journal:${encodeURIComponent(scope)}`;
    store.set(
      prefix,
      JSON.stringify({
        stamp,
        text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: stamp % 10 }),
      }),
    );
    store.set(`${prefix}:session`, JSON.stringify({ stamp, deleted: true }));
  };
  put(k, 100);
  put(bob, 100);
  store.set(
    "meowquiz:journal:acct_alice",
    JSON.stringify({ stamp: 90, text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 5 }) }),
  );
  store.set("meowquiz:journal:acct_alice:session", JSON.stringify({ stamp: 90, deleted: true }));
  store.set(
    "meowquiz:journal:acct_bob",
    JSON.stringify({ stamp: 90, text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 6 }) }),
  );
  store.set(
    "meowquiz:journal:local",
    JSON.stringify({ stamp: 90, text: JSON.stringify({ ...DEFAULT_SETTINGS, teamCount: 7 }) }),
  );
  store.set("meowquiz:journal:local:session", JSON.stringify({ stamp: 90, deleted: true }));

  await removeSpace(root, k);
  expect(store.has(`meowquiz:journal:${k}`)).toBe(false);
  expect(store.has(`meowquiz:journal:${k}:session`)).toBe(false);
  expect(store.has("meowquiz:journal:acct_alice")).toBe(false);
  expect(store.has("meowquiz:journal:acct_alice:session")).toBe(false);
  expect(store.has(`meowquiz:journal:${bob}`)).toBe(true);
  expect(store.has("meowquiz:journal:acct_bob")).toBe(true);
  expect(store.has("meowquiz:journal:local")).toBe(true);
  expect(store.has("meowquiz:journal:local:session")).toBe(true);
});

test("removing an account space clears only that account's settings and session journals", async () => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
  const { settingsJournal } = await import("./persistence");
  const { DEFAULT_SETTINGS } = await import("../core/settings");
  const k = await accountKey("acct_alice");
  const bob = await accountKey("acct_bob");
  for (const scope of [k, bob, "local"]) {
    const prefix = `meowquiz:journal:${encodeURIComponent(scope)}`;
    settingsJournal(scope).put(100, { ...DEFAULT_SETTINGS, teamCount: 5 });
    store.set(`${prefix}:session`, JSON.stringify({ stamp: 100, deleted: true }));
  }
  await removeSpace(new MemoryStorage(), k);
  const kPrefix = `meowquiz:journal:${encodeURIComponent(k)}`;
  expect(store.has(kPrefix)).toBe(false);
  expect(store.has(`${kPrefix}:session`)).toBe(false);
  const bobPrefix = `meowquiz:journal:${encodeURIComponent(bob)}`;
  expect(store.has(bobPrefix)).toBe(true);
  expect(store.has(`${bobPrefix}:session`)).toBe(true);
  expect(store.has("meowquiz:journal:local")).toBe(true);
  expect(store.has("meowquiz:journal:local:session")).toBe(true);
});
