import { parseQuiz } from "../src/core/quiz";
import { describe, expect, test } from "bun:test";
import { body, doc, makeLibrary } from "./test-harness";
import { device, PNG, sha, uid } from "./test-sync";

const A = uid(1);

test("a delayed public copy cannot recreate files after account shutdown", async () => {
  const a = device(makeLibrary());
  await a.engine.start();
  const quiz = parseQuiz(doc());
  const { id } = await a.engine.copyPublic(quiz);
  await a.engine.stop();
  await a.storage.remove("quizzes/" + id + ".json");
  await expect(a.engine.copyPublic(quiz)).rejects.toThrow("session ended");
  expect(await a.storage.list("quizzes")).toEqual([]);
});

test("publication requires a closed, acknowledged and unchanged cloud file", async () => {
  const a = device(makeLibrary());
  await a.write(A, "Title", "question");
  expect(await a.engine.cleanRevision(A)).toBeNull();
  await a.engine.syncNow();
  expect(await a.engine.cleanRevision(A)).toEqual({
    uid: A,
    title: "Title",
    rev: 1,
    hash: a.engine.syncState.entries[A]?.baseHash ?? "",
  });
  const editor = await a.engine.openInEditor(A);
  expect(await a.engine.cleanRevision(A)).toBeNull();
  await editor.release();
  await a.write(A, "Changed", "question");
  expect(await a.engine.cleanRevision(A)).toBeNull();
  await a.engine.syncNow();
  expect((await a.engine.cleanRevision(A))?.rev).toBe(2);
  await a.storage.remove(`quizzes/${A}.json`);
  expect(await a.engine.cleanRevision(A)).toBeNull();
});

describe("pull, push, media (C01, C02, journey 3-4)", () => {
  test("a quiz with an image reaches a second device byte-identical; media upload once", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "Игра", "вопрос", PNG);
    await a.engine.syncNow();
    expect(a.engine.snapshot.status).toBe("idle");
    expect(a.faults.puts).toBe(1);
    await b.engine.start();
    expect(await b.read(A)).toBe(await a.read(A));
    const name = `${(await sha(PNG)).slice(0, 24)}.png`;
    expect(await b.storage.readBytes(`media/${A}/${name}`)).toEqual(PNG);
    // B edits the title and adds nothing else: A fast-forwards, the file keeps its uid name, media untouched
    await a.storage.writeTextAtomic("session.json", '{"saved":"game"}');
    await b.write(A, "Игра 2", "вопрос", PNG);
    await b.engine.syncNow();
    expect(b.faults.mediaPuts).toBe(0); // dedupe: the server already had the image
    await a.engine.syncNow();
    expect(await a.read(A)).toBe(await b.read(A));
    expect(await a.storage.list("quizzes")).toEqual([`${A}.json`]);
    expect(await a.storage.readBytes(`media/${A}/${name}`)).toEqual(PNG);
    expect(await a.storage.readText("session.json")).toBe('{"saved":"game"}');
  });

  test("an idle sync makes no PUT; /changes carries only changed heads (journey 6)", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    const puts = a.faults.puts;
    await a.engine.syncNow();
    expect(a.faults.puts).toBe(puts);
    await a.write(uid(2), "U", "q");
    await a.engine.syncNow();
    expect(a.faults.puts).toBe(puts + 1);
  });
});

describe("lost acks (C04)", () => {
  test("lost ack: the retry adopts by hash, one revision, no conflict copy", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    a.faults.dropAck = 1;
    await a.engine.syncNow();
    expect(a.engine.snapshot.status).toBe("offline");
    await a.engine.syncNow();
    expect(a.engine.snapshot.status).toBe("idle");
    expect(await a.storage.list("quizzes")).toEqual([`${A}.json`]);
    expect(a.events.filter((e) => e.kind === "conflict-copy")).toEqual([]);
    expect((await server.store.revisions("acct_alice", A)).length).toBe(1);
  });

  test("lost ack then a remote edit: own hash in `recent` adopts, then fast-forwards", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    await b.engine.start();
    await a.write(A, "T", "edit by A");
    a.faults.dropAck = 1;
    await a.engine.syncNow(); // the server has A's edit as rev 2, A never learned
    await b.engine.syncNow(); // B pulls rev 2 ...
    await b.write(A, "T", "later edit by B"); // ... and moves on to rev 3
    await b.engine.syncNow();
    await b.engine.syncNow();
    await a.engine.syncNow();
    expect(a.events.filter((e) => e.kind === "conflict-copy")).toEqual([]);
    expect(await a.read(A)).toBe(await b.read(A));
  });

  test("a crash between the quiz write and the sidecar write is adopted", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    await a.storage.remove("sync.json"); // sidecar lost
    const fresh = device(server, { storage: a.storage });
    await fresh.engine.start();
    expect(fresh.events.filter((e) => e.kind === "conflict-copy")).toEqual([]);
    expect(await fresh.storage.list("quizzes")).toEqual([`${A}.json`]);
  });
});

describe("conflict copy (C06, journey 7)", () => {
  test("both edit offline: one wins, the other becomes a conflict copy; both texts survive; devices converge", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    await b.engine.start();
    await a.write(A, "T", "A offline edit");
    await b.write(A, "T", "B offline edit");
    const textA = await a.read(A);
    const textB = await b.read(A);
    await a.engine.syncNow();
    await b.engine.syncNow();
    await a.engine.syncNow();
    const filesA = await a.storage.list("quizzes");
    const filesB = await b.storage.list("quizzes");
    expect(filesA.length).toBe(2);
    expect(filesB).toEqual(filesA);
    const copy = b.events.find((e) => e.kind === "conflict-copy");
    expect(copy).toBeDefined();
    expect(await b.read(A)).toBe(textA); // remote head owns the uid
    const copyText = await b.read(copy?.kind === "conflict-copy" ? copy.copyUid : "");
    expect(copyText).toContain("B offline edit");
    expect(copyText).toContain("conflict");
    expect(textB).toContain("B offline edit");
    for (const f of filesA) expect(await a.read(f.slice(0, -5))).toBe(await b.read(f.slice(0, -5)));
  });
});

describe("delete vs edit (C07)", () => {
  test("a local delete loses to a remote edit (R4); a clean tombstone removes the local file", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    await b.engine.start();
    await b.write(A, "T", "B edit");
    await b.engine.syncNow();
    await a.engine.userLibrary().remove(A); // A deletes while B edited
    await a.engine.syncNow();
    expect(await a.read(A)).toBe(await b.read(A)); // edit beats delete
    expect(a.events.some((e) => e.kind === "edit-kept")).toBe(true);
    // now B deletes cleanly; A (clean) drops the file
    await b.engine.userLibrary().remove(A);
    await b.engine.syncNow();
    await a.engine.syncNow();
    expect(await a.read(A)).toBeNull();
    expect(a.engine.syncState.entries[A]).toBeUndefined();
  });

  test("a remote delete vs a dirty local edit keeps the edit as a new uid", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    await b.engine.start();
    await b.engine.userLibrary().remove(A);
    await b.engine.syncNow();
    await a.write(A, "T", "A dirty edit");
    await a.engine.syncNow();
    const files = await a.storage.list("quizzes");
    expect(files.length).toBe(1);
    expect(files[0]).not.toBe(`${A}.json`);
    expect(await a.storage.readText(`quizzes/${files[0]}`)).toContain("A dirty edit");
    expect(server.db.query("SELECT COUNT(*) AS n FROM revisions WHERE uid = ?").get(A)).toEqual({
      n: 0,
    });
  });
});

describe("tombstone expiry, reset, detached (C08, C33-ish)", () => {
  test("expired tombstones reset a stale device: clean absent removed, dirty absent detached with zero PUTs", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    const [c1, c2, c3] = [uid(11), uid(12), uid(13)] as const;
    for (const id of [c1, c2, c3]) await a.write(id, `Q${id.slice(-2)}`, "q");
    await a.engine.syncNow();
    await b.engine.start();
    // A deletes c1 and c2; time passes; tombstones are pruned
    await a.engine.userLibrary().remove(c1);
    await a.engine.userLibrary().remove(c2);
    await a.engine.syncNow();
    server.clock.now += 91 * 86_400_000;
    await server.store.pruneTombstones(server.clock.now);
    await b.write(c2, "dirty", "B local edit of a deleted quiz");
    const puts = b.faults.puts;
    await b.engine.syncNow();
    expect(await b.read(c1)).toBeNull(); // clean, absent: removed
    expect(await b.read(c2)).toContain("B local edit"); // dirty, absent: kept...
    expect(b.engine.syncState.detached[c2]).toBeDefined(); // ...unlinked
    expect(b.faults.puts).toBe(puts); // zero PUTs
    await b.engine.syncNow();
    expect(b.faults.puts).toBe(puts); // and never auto-uploaded later
    expect(await b.read(c3)).not.toBeNull();
  });

  test("more than 200 heads and a floor: a fresh device pulls all of them, no reset loop", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(uid(99), "first", "q");
    await a.engine.syncNow(); // creates the account row and gen
    const gen = ((await server.store.account("acct_alice")) ?? { gen: "" }).gen;
    for (let i = 1; i <= 201; i += 1) {
      if (i % 100 === 0) server.db.exec("UPDATE accounts SET quiz_count = 0"); // the 200-quiz quota is C12's job
      await server.lib.put("acct_alice", uid(100 + i), gen, await body(doc(`Q${i}`, "q"), 0));
    }
    server.db.exec("UPDATE accounts SET tomb_floor_seq = 5");
    const fresh = device(server);
    await fresh.engine.start();
    expect((await fresh.storage.list("quizzes")).length).toBe(202);
    expect(fresh.engine.snapshot.status).toBe("idle");
  });

  test("a wipe (new gen, rows gone) detaches every local file and uploads nothing (R5)", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    server.db.exec("DELETE FROM quizzes; DELETE FROM revisions; DELETE FROM accounts;");
    const puts = a.faults.puts;
    await a.engine.syncNow();
    expect(a.faults.puts).toBe(puts);
    expect(a.engine.syncState.detached[A]).toBe("gen changed");
    expect(await a.read(A)).not.toBeNull();
  });

  test("a rotated gen (restore runbook) resets before any push: zero PUTs, the local edit is detached", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    await a.engine.syncNow();
    await server.store.rotateGen("acct_alice", "e".repeat(32)); // restore runbook step
    await a.write(A, "T", "edit after restore");
    const puts = a.faults.puts;
    await a.engine.syncNow();
    expect(a.faults.puts).toBe(puts); // the pull sees the new gen first; nothing can land on a reused rev
    expect(a.engine.syncState.detached[A]).toBe("gen changed");
  });
});

describe("editor interleave (C35, R1, R2)", () => {
  test("a pull never writes an open uid; the editor save becomes a conflict copy", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    await b.engine.start();
    const handle = await a.engine.openInEditor(A);
    const before = await a.read(A);
    await b.write(A, "T", "remote edit");
    await b.engine.syncNow();
    await a.engine.syncNow();
    expect(await a.read(A)).toBe(before); // untouched
    expect(a.engine.remoteChanged(A)).toBe(true);
    const draft =
      (await a.engine.library.load(A)) ??
      (() => {
        throw new Error("load");
      })();
    const theme = draft.themes[0];
    if (theme) theme.questions[0] = { type: "text", text: "editor draft", answer: "a" };
    await expect(a.engine.editorSave(null, draft, A)).rejects.toThrow("EDITOR_HANDLE_INVALID");
    await expect(a.engine.editorSave(handle, draft, "another")).rejects.toThrow(
      "EDITOR_HANDLE_INVALID",
    );
    expect(await a.read(A)).toBe(before);
    const saved = await a.engine.editorSave(handle, draft, A);
    expect(saved.conflicted).toBe(false); // the file did not change under the editor: a normal save
    await handle.release();
    await a.engine.syncNow();
    await b.engine.syncNow();
    const texts = await Promise.all(
      (await a.storage.list("quizzes")).map((f) => a.read(f.slice(0, -5))),
    );
    expect(texts.some((t) => t?.includes("remote edit"))).toBe(true);
    expect(texts.some((t) => t?.includes("editor draft"))).toBe(true);
  });

  test("another writer changed the file between open and save: the draft goes to a new uid", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    const handle = await a.engine.openInEditor(A);
    await a.write(A, "T", "other writer"); // e.g. a second tab's save
    const draft =
      (await a.engine.library.load(A)) ??
      (() => {
        throw new Error("load");
      })();
    const theme = draft.themes[0];
    if (theme) theme.questions[0] = { type: "text", text: "my draft", answer: "a" };
    const saved = await a.engine.editorSave(handle, draft, A);
    expect(saved.conflicted).toBe(true);
    expect(saved.id).not.toBe(A);
    expect(await a.read(A)).toContain("other writer");
    expect(await a.read(saved.id)).toContain("my draft");
  });

  test("a push CONFLICT while the uid is open leaves the file untouched; a reload reconciles it", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    await b.engine.start();
    await b.write(A, "T", "remote");
    await b.engine.syncNow();
    const handle = await a.engine.openInEditor(A);
    await a.write(A, "T", "local dirty");
    const dirty = await a.read(A);
    await a.engine.syncNow();
    expect(await a.read(A)).toBe(dirty);
    expect(a.engine.remoteChanged(A)).toBe(true);
    // reload: a new engine over the same storage with the deferred head in the sidecar
    const reloaded = device(server, { storage: a.storage });
    await reloaded.engine.start();
    expect(reloaded.engine.remoteChanged(A)).toBe(false);
    const files = await a.storage.list("quizzes");
    expect(files.length).toBe(2); // remote owns A, the dirty text is a conflict copy
    expect(await a.read(A)).toContain("remote");
    void handle;
  });
});

describe("errors and status", () => {
  test("401 pauses with a sign-in status, 410 locks; editing continues locally", async () => {
    const server = makeLibrary();
    const a = device(server);
    await a.write(A, "T", "q");
    a.faults.down = "SESSION_ENDED";
    await a.engine.syncNow();
    expect(a.engine.snapshot.status).toBe("signin");
    expect(a.engine.snapshot.pending).toBe(1);
    a.faults.down = "ACCOUNT_GONE";
    const b = device(server);
    b.faults.down = "ACCOUNT_GONE";
    await b.engine.syncNow();
    expect(b.engine.snapshot.status).toBe("gone");
    expect(b.events.some((e) => e.kind === "gone")).toBe(true);
  });

  test("offline: backoff is scheduled, pending counts the dirty quiz", async () => {
    const server = makeLibrary();
    const timers: number[] = [];
    const a = device(server, {
      scheduler: { setTimeout: (_f, ms) => timers.push(ms), clearTimeout: () => undefined },
    });
    await a.write(A, "T", "q");
    a.faults.down = "NETWORK";
    await a.engine.syncNow();
    expect(a.engine.snapshot.status).toBe("offline");
    expect(a.engine.snapshot.pending).toBe(1);
    expect(timers.at(-1)).toBe(2000);
    await a.engine.syncNow();
    expect(timers.at(-1)).toBe(4000);
  });

  test("a legacy-named image is normalised to a content-addressed name before the push", async () => {
    const server = makeLibrary();
    const a = device(server);
    const quiz = await a.write(A, "T", "see [[img:pic.png|m]]");
    expect(quiz.themes[0]?.questions[0]).toBeDefined();
    await a.storage.writeBytesAtomic(`media/${A}/pic.png`, PNG);
    await a.engine.syncNow();
    const name = `${(await sha(PNG)).slice(0, 24)}.png`;
    expect(await a.read(A)).toContain(name);
    expect(a.engine.snapshot.status).toBe("idle");
    expect((await server.store.missingRefs("acct_alice", [name])).length).toBe(0);
  });

  test("import = move: the device original goes away only after the first successful push", async () => {
    const server = makeLibrary();
    const deviceStorage = (await import("../src/services/memory")).MemoryStorage;
    const root = new deviceStorage();
    const { QuizLibrary } = await import("../src/services/library");
    const rootLib = new QuizLibrary(root);
    const { createBlankQuiz } = await import("../src/core/quiz");
    const saved = await rootLib.save(createBlankQuiz("Local"));
    const a = device(server, { deviceStorage: root });
    await a.engine.userLibrary().save(saved.quiz, A);
    const { contentHash } = await import("../src/core/content-hash");
    await a.engine.recordMove(A, saved.id, await contentHash(await rootLib.load(saved.id)));
    expect(await rootLib.exists(saved.id)).toBe(true);
    a.faults.down = "NETWORK";
    await a.engine.syncNow();
    expect(await rootLib.exists(saved.id)).toBe(true); // push failed: nothing removed
    a.faults.down = null;
    await a.engine.syncNow();
    expect(await rootLib.exists(saved.id)).toBe(false);
  });
});
