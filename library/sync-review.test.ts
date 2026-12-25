import { describe, expect, test } from "bun:test";
import { contentHash } from "../src/core/content-hash";
import { createBlankQuiz } from "../src/core/quiz";
import { QuizLibrary } from "../src/services/library";
import { importToCloud, keepIndependentCopies } from "../src/services/library-spaces";
import { MemoryStorage } from "../src/services/memory";
import type { Res, SyncApi } from "../src/contracts/library";
import { Library } from "./core";
import { makeLibrary, SUB } from "./test-harness";
import { device, libraryApi, PNG, sha, uid, type Faults } from "./test-sync";

const A = uid(1);
const noFaults = (): Faults => ({
  dropAck: 0,
  down: null,
  puts: 0,
  deletes: 0,
  mediaPuts: 0,
  mediaGets: 0,
});
const imageName = async (): Promise<string> => `${(await sha(PNG)).slice(0, 24)}.png`;

/** Rebuilds the server core over the SAME store with different deps (e.g. read-only). */
function otherLibrary(server: ReturnType<typeof makeLibrary>, readOnly: boolean): Library {
  return new Library({
    store: server.store,
    blob: server.blob,
    now: () => server.clock.now,
    randomHex: (n) => "f".repeat(n * 2),
    readOnly,
  });
}

describe("C-1: read-only and empty gen are never an empty account", () => {
  test("a read-only server (503) removes and detaches nothing; the engine backs off", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "clean linked");
    await a.write(uid(2), "U", "second");
    await a.engine.syncNow();
    const before = [await a.read(A), await a.read(uid(2))];
    const api = libraryApi(otherLibrary(server, true), SUB, noFaults());
    const ro = device(server, { storage: a.storage, api });
    await ro.engine.start();
    expect(ro.engine.snapshot.status).toBe("offline");
    expect([await a.read(A), await a.read(uid(2))]).toEqual(before);
    expect(Object.keys(ro.engine.syncState.detached)).toEqual([]);
    expect(Object.keys(ro.engine.syncState.entries).length).toBe(2);
    // a brand-new device must not store gen "" as a cursor either
    const fresh = device(server, { api });
    await fresh.engine.start();
    expect(fresh.engine.syncState.gen).toBe("");
  });

  test("a response with gen '' from any server is 'retry later', zero removes", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    const real = libraryApi(server.lib, SUB, noFaults());
    const empty: Res<{ gen: string; seq: number; more: boolean; items: never[] }> = {
      ok: true,
      value: { gen: "", seq: 0, more: false, items: [] },
    };
    const api: SyncApi = { ...real, changes: async () => empty };
    const b = device(server, { storage: a.storage, api });
    await b.engine.start();
    expect(b.engine.snapshot.status).toBe("offline");
    expect(await b.read(A)).not.toBeNull();
    expect(b.engine.syncState.gen).not.toBe("");
  });
});

describe("C-2: sign-out never drops local-only data silently", () => {
  test("an invalid uppercase extension preserves exact bytes, attachments and existing device copies", async () => {
    const a = device(makeLibrary());
    const root = new MemoryStorage();
    root.info = async () => ({ root: "test", portable: false, fallback: false });
    await root.writeTextAtomic("quizzes/recovered-saved.json", "existing");
    await a.storage.writeTextAtomic("quizzes/saved.JSON", "uppercase");
    await a.storage.writeTextAtomic("quizzes/saved.json", "lowercase");
    await a.storage.writeBytesAtomic("media/saved/a.png", PNG);
    const changes = await a.engine.unsynced();
    const ids = await keepIndependentCopies(root, a.storage, changes, "k");
    expect(ids).toHaveLength(2);
    expect(
      await Promise.all(ids.map((id) => root.readText(`quizzes/${id}.json`))).then((v) =>
        v.toSorted(),
      ),
    ).toEqual(["lowercase", "uppercase"]);
    expect(await root.readText("quizzes/recovered-saved.json")).toBe("existing");
    for (const id of ids) expect(await root.readBytes(`media/${id}/a.png`)).toEqual(PNG);
  });

  test("damaged parseable quizzes and repeated extensions are copied without overwrites", async () => {
    const a = device(makeLibrary());
    const root = new MemoryStorage();
    root.info = async () => ({ root: "test", portable: false, fallback: false });
    const damaged = '{"themes":"recover me","extra":true}';
    await a.storage.writeTextAtomic(`quizzes/${A}.json`, damaged);
    await a.storage.writeTextAtomic("quizzes/x.json.json.JSON", "broken");
    await root.writeTextAtomic("quizzes/recovered-x.json.json", "untouched");
    const ids = await keepIndependentCopies(root, a.storage, await a.engine.unsynced(), "k");
    expect(await root.readText("quizzes/recovered-x.json.json")).toBe("untouched");
    expect(await Promise.all(ids.map((id) => root.readText(`quizzes/${id}.json`)))).toEqual(
      expect.arrayContaining([damaged, "broken"]),
    );
  });

  test("lossy local documents survive remote edits and tombstones without pushing", async () => {
    for (const remove of [false, true]) {
      const server = makeLibrary();
      const a = device(server),
        b = device(server);
      await a.write(A, "Original", "text");
      await a.engine.syncNow();
      await b.engine.start();
      const raw = JSON.stringify({ ...JSON.parse((await a.read(A)) ?? "{}"), unknown: "keep" });
      await a.storage.writeTextAtomic(`quizzes/${A}.json`, raw);
      if (remove) await b.engine.userLibrary().remove(A);
      else await b.write(A, "Changed", "changed");
      await b.engine.syncNow();
      await a.engine.syncNow();
      expect(await a.read(A)).toBe(raw);
      expect((await a.engine.unsynced())[0]?.kind).toBe("invalid");
      expect(a.faults.puts).toBe(1);
    }
  });

  test("detached, corrupt and non-uid files are counted as unsynced", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    await server.store.rotateGen(SUB, "e".repeat(32)); // a reset detaches the dirty file
    await a.write(A, "T", "edited after restore");
    await a.engine.syncNow();
    await a.storage.writeTextAtomic("quizzes/broken.json", "{not json");
    await a.storage.writeTextAtomic(`quizzes/${uid(9)}.json`, "{not json");
    const kinds = Object.fromEntries((await a.engine.unsynced()).map((u) => [u.uid, u.kind]));
    expect(kinds).toEqual({ [A]: "detached", broken: "invalid", [uid(9)]: "invalid" });
    // the status counter stays about what a push can deliver
    expect(a.engine.snapshot.pending).toBe(0);
  });
});

describe("I-1: the editor draft comes from the engine's read (C1)", () => {
  test("a pull between the editor's own read and its registration cannot desync text and hash", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    await b.engine.start();
    const stale = await a.read(A); // what a separate load() would have returned
    await b.write(A, "T", "remote edit");
    await b.engine.syncNow();
    const sync = a.engine.syncNow(); // running at the registration: the remote edit must wait
    const handle = await a.engine.openInEditor(A);
    await sync;
    expect(handle.text).toBe(stale);
    expect(a.engine.remoteChanged(A)).toBe(true);
    expect(handle.text).toBe(await a.read(A));
    expect(handle.openHash).toBe(await contentHash(JSON.parse(handle.text ?? "null")));
  });
});

/** Rolls the tombstone floor up so the next pull is a reset with the SAME gen. */
const forceFullScan = (server: ReturnType<typeof makeLibrary>): void => {
  server.db.exec("UPDATE accounts SET tomb_floor_seq = seq");
};

describe("I-2: R1 holds on the full-scan and no-link paths, images included", () => {
  test("full scan: an open clean uid with a newer remote is deferred, not downloaded", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base", PNG);
    await a.engine.syncNow();
    await b.engine.start();
    const handle = await a.engine.openInEditor(A);
    await a.storage.writeBytesAtomic(`media/${A}/draft-image.png`, PNG); // inserted while editing
    const before = await a.read(A);
    await b.write(A, "T", "remote edit", PNG);
    await b.engine.syncNow();
    forceFullScan(server);
    await a.engine.syncNow();
    expect(await a.read(A)).toBe(before);
    expect(await a.storage.readBytes(`media/${A}/draft-image.png`)).toEqual(PNG);
    expect(a.engine.remoteChanged(A)).toBe(true);
    await handle.release();
    expect(await a.read(A)).toContain("remote edit");
  });

  test("full scan: a remotely deleted uid that is open keeps its file and images until release", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base", PNG);
    await a.engine.syncNow();
    await b.engine.start();
    const handle = await a.engine.openInEditor(A);
    await b.engine.userLibrary().remove(A);
    await b.engine.syncNow();
    forceFullScan(server);
    await a.engine.syncNow();
    expect(await a.read(A)).not.toBeNull();
    expect(await a.storage.readBytes(`media/${A}/${await imageName()}`)).toEqual(PNG);
    await handle.release();
    expect(await a.read(A)).toBeNull(); // clean at release: the tombstone now applies
  });

  test("no link yet (lost ack) and open: the head waits; on release the conflict copy keeps the images", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "first", PNG);
    a.faults.dropAck = 1;
    await a.engine.syncNow(); // the server has rev 1; a has no entry
    expect(a.engine.syncState.entries[A]).toBeUndefined();
    const handle = await a.engine.openInEditor(A);
    await a.write(A, "T", "edited in the editor", PNG);
    const mine = await a.read(A);
    await a.engine.syncNow();
    expect(await a.read(A)).toBe(mine); // never written under the editor
    expect(a.engine.remoteChanged(A)).toBe(true);
    await handle.release();
    const files = await a.storage.list("quizzes");
    expect(files.length).toBe(2);
    expect(await a.read(A)).toContain("first");
    const copy = files.map((f) => f.slice(0, -5)).find((id) => id !== A) ?? "";
    expect(await a.read(copy)).toContain("edited in the editor");
    expect(await a.storage.readBytes(`media/${copy}/${await imageName()}`)).toEqual(PNG);
  });
});

describe("I-5: a never-synced file against a tombstone does not livelock", () => {
  test("it is detached once, not retried every round", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await b.write(A, "T", "b");
    await b.engine.syncNow();
    await b.engine.userLibrary().remove(A);
    await b.engine.syncNow(); // tombstone for A
    await a.write(A, "T", "a, never synced");
    await a.engine.syncNow();
    expect(a.engine.snapshot.status).toBe("idle");
    expect(a.engine.syncState.detached[A]).toBeDefined();
    const puts = a.faults.puts;
    await a.engine.syncNow();
    expect(a.faults.puts).toBe(puts);
    expect(await a.read(A)).toContain("a, never synced");
  });
});

async function importAndSync(edit: boolean) {
  {
    const server = makeLibrary();
    const root = new MemoryStorage();
    const a = device(server, { deviceStorage: root });
    const rootLib = new QuizLibrary(root);
    const original = (await rootLib.save(createBlankQuiz("Orig"))).id;
    await importToCloud({
      root,
      space: a.storage,
      engine: a.engine,
      localIds: [original],
      removeOriginal: true,
    });
    if (edit) {
      const q = (await rootLib.load(original)) ?? createBlankQuiz("Orig");
      await rootLib.save({ ...q, title: "Orig edited on this device" }, original);
    }
    await a.engine.syncNow();
    return { rootLib };
  }
}

describe("I-6: import-as-move never removes an edited device original", () => {
  test("unknown device fields survive deduplicated moves and changes before acknowledgement", async () => {
    for (const key of ["other", "__proto__"]) {
      const root = new MemoryStorage();
      const a = device(makeLibrary(), { deviceStorage: root });
      const original = await new QuizLibrary(root).save(createBlankQuiz("Original"));
      const path = `quizzes/${original.id}.json`;
      const opts = {
        root,
        space: a.storage,
        engine: a.engine,
        localIds: [original.id],
        removeOriginal: true,
      };
      await importToCloud(opts);
      const modified = JSON.stringify({
        ...JSON.parse((await root.readText(path)) ?? "{}"),
        [key]: "keep",
      });
      await root.writeTextAtomic(path, modified);
      await a.engine.syncNow();
      expect(await root.readText(path)).toBe(modified);
      await expect(importToCloud(opts)).rejects.toThrow();
      expect(await root.readText(path)).toBe(modified);
    }
  });

  test("a changed answer, staged replacement or legacy move never authorizes removal", async () => {
    for (const mode of ["answer", "replacement", "legacy", "same"]) {
      const root = new MemoryStorage();
      const lib = new QuizLibrary(root);
      const a = device(makeLibrary(), { deviceStorage: root });
      const quiz = createBlankQuiz("Answers");
      const theme = quiz.themes[0];
      if (!theme) throw new Error("missing theme");
      const choice = {
        type: "choice" as const,
        text: "Question",
        options: ["A", "B", "C", "D"],
        correctIndex: 1,
      };
      theme.questions[0] = choice;
      const { id } = await lib.save(quiz);
      const [importedUid] = await importToCloud({
        root,
        space: a.storage,
        engine: a.engine,
        localIds: [id],
        removeOriginal: true,
      });
      if (!importedUid) throw new Error("missing import");
      if (mode === "answer") {
        theme.questions[0] = { ...choice, correctIndex: 2 };
        await lib.save(quiz, id);
      }
      if (mode === "replacement") await a.write(importedUid, "Replacement", "other");
      if (mode === "legacy") delete a.engine.syncState.moves[importedUid]?.wire;
      await a.engine.syncNow();
      expect(await lib.exists(id)).toBe(mode !== "same");
      if (mode === "answer")
        expect((await lib.load(id))?.themes[0]?.questions[0]).toMatchObject({ correctIndex: 2 });
    }
  });

  test("untouched original: removed after the first push", async () => {
    const { rootLib } = await importAndSync(false);
    expect((await rootLib.list()).length).toBe(0);
  });

  test("edited after the import was recorded: kept", async () => {
    const { rootLib } = await importAndSync(true);
    expect((await rootLib.list()).map((q) => q.title)).toContain("Orig edited on this device");
  });
});

describe("stop drains the queue", () => {
  test("after stop() resolves nothing is in flight", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    const sync = a.engine.syncNow();
    await a.engine.stop();
    expect(a.engine.snapshot.status).toBe("idle");
    await sync;
  });
});

test("the picker marks only the exact acknowledged revision as saved", async () => {
  const a = device(makeLibrary());
  await a.write(A, "Quiz", "first");
  expect(await a.engine.isSavedRevision(A)).toBe(false);
  await a.engine.syncNow();
  expect(await a.engine.isSavedRevision(A)).toBe(true);
  await a.write(A, "Quiz", "edited");
  expect(await a.engine.isSavedRevision(A)).toBe(false);
  await a.engine.syncNow();
  expect(await a.engine.isSavedRevision(A)).toBe(true);
  await a.engine.stop();
  expect(await a.engine.isSavedRevision(A)).toBe(false);
});
