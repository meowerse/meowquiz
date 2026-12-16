import { describe, expect, test } from "bun:test";
import { unzipSync } from "fflate";
import { DATA_LAYOUT } from "../contracts/storage";
import type { Quiz } from "../contracts/quiz";
import { contentHash } from "../core/content-hash";
import { createBlankQuiz, serializeQuiz, serializeQuizText } from "../core/quiz";
import { GameSession } from "../core/session";
import { exportBackup, restoreBackup } from "./backup";
import { migrateLegacyData } from "./legacy";
import { QuizLibrary } from "./library";
import { MemoryStorage } from "./memory";
import {
  clearSession,
  loadWorkspace,
  saveSession,
  sessionQuizPath,
  sessionQuizQuarantinePath,
} from "./persistence";
import {
  collectSessionSnapshots,
  DEFAULT_SNAPSHOT_GRACE_MS,
  isSnapshotTextFor,
  rebaseSnapshotLedger,
} from "./snapshot-gc";
import { resolveStoredQuizId } from "./quiz-aliases";

function quizWith(id: string, title: string, text = "Q"): Quiz {
  const quiz = createBlankQuiz(title);
  const theme = quiz.themes[0];
  if (!theme) throw new Error("missing theme");
  theme.questions[0] = { type: "text", text, answer: "A" };
  return { ...quiz, id };
}

async function revisionOf(quiz: Quiz): Promise<string> {
  return contentHash(serializeQuiz(quiz));
}

async function savedSession(storage: MemoryStorage, quiz: Quiz, stamp: number, answer = false) {
  const session = GameSession.create(quiz, ["A", "B"]);
  if (answer) {
    session.openQuestion(0, 0);
    session.resolve(true);
  }
  expect(await saveSession(storage, session, stamp)).toBe(true);
  return session;
}

function candidatesOf(text: string | null): Record<string, number> {
  const raw = JSON.parse(text ?? "{}") as { candidates?: Record<string, number> };
  return raw.candidates ?? {};
}

function cursorOf(text: string | null): string {
  const raw = JSON.parse(text ?? "{}") as { cursor?: string };
  return raw.cursor ?? "";
}

describe("snapshot garbage collection", () => {
  test("keeps referenced/recent snapshots and deletes only unreferenced ones after grace", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const librarySaved = await library.save(quizWith("", "Library quiz"));
    const libraryRevision = await revisionOf(librarySaved.quiz);
    await savedSession(storage, librarySaved.quiz, 100);

    const oldQuiz = quizWith("old-game", "Old game");
    const oldRevision = await revisionOf(oldQuiz);
    await savedSession(storage, oldQuiz, 200);

    const currentQuiz = quizWith("current-game", "Current game");
    const currentRevision = await revisionOf(currentQuiz);
    const currentSession = await savedSession(storage, currentQuiz, 300, true);

    expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toHaveLength(3);

    const first = await collectSessionSnapshots(storage, {
      now: 1_000,
      graceMs: 500,
    });
    expect(first.deleted).toEqual([]);
    expect(first.kept.toSorted()).toEqual([currentRevision, libraryRevision].toSorted());
    expect(first.pending).toEqual([oldRevision]);
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [oldRevision]: 1_000,
    });
    expect(await storage.readText(sessionQuizPath(oldRevision))).not.toBeNull();

    const before = await collectSessionSnapshots(storage, {
      now: 1_499,
      graceMs: 500,
    });
    expect(before.deleted).toEqual([]);
    expect(before.pending).toEqual([oldRevision]);
    expect(await storage.readText(sessionQuizPath(oldRevision))).not.toBeNull();

    const after = await collectSessionSnapshots(storage, {
      now: 1_500,
      graceMs: 500,
    });
    expect(after.deleted).toEqual([oldRevision]);
    expect(await storage.readText(sessionQuizPath(oldRevision))).toBeNull();
    expect(await storage.readText(sessionQuizPath(libraryRevision))).not.toBeNull();
    expect(await storage.readText(sessionQuizPath(currentRevision))).not.toBeNull();
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({});
    expect((await loadWorkspace(storage)).session?.sessionId).toBe(currentSession.sessionId);
    expect((await loadWorkspace(storage)).session?.answeredCount).toBe(1);
    expect(DEFAULT_SNAPSHOT_GRACE_MS).toBeGreaterThan(0);
  });

  test("deleting a game starts the recovery grace and keeps the library snapshot", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const librarySaved = await library.save(quizWith("", "Kept in library"));
    const libraryRevision = await revisionOf(librarySaved.quiz);
    await savedSession(storage, librarySaved.quiz, 100);

    const gameQuiz = quizWith("deleted-game", "Deleted game");
    const gameRevision = await revisionOf(gameQuiz);
    await savedSession(storage, gameQuiz, 200);
    await clearSession(storage, 300);

    await collectSessionSnapshots(storage, { now: 2_000, graceMs: 500 });
    expect(await storage.readText(sessionQuizPath(gameRevision))).not.toBeNull();
    expect(await storage.readText(sessionQuizPath(libraryRevision))).not.toBeNull();

    const stillGrace = await collectSessionSnapshots(storage, { now: 2_499, graceMs: 500 });
    expect(stillGrace.deleted).toEqual([]);
    expect(await storage.readText(sessionQuizPath(gameRevision))).not.toBeNull();

    const expired = await collectSessionSnapshots(storage, { now: 2_500, graceMs: 500 });
    expect(expired.deleted).toEqual([gameRevision]);
    expect(await storage.readText(sessionQuizPath(gameRevision))).toBeNull();
    expect(await storage.readText(sessionQuizPath(libraryRevision))).not.toBeNull();
    expect((await loadWorkspace(storage)).session).toBeNull();
    expect(await library.load(librarySaved.id)).not.toBeNull();
  });

  test("active/in-memory revisions passed as keepRevisions survive old deadlines", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("active-game", "Active game");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });

    const kept = await collectSessionSnapshots(storage, {
      now: 5_000,
      graceMs: 100,
      keepRevisions: [revision],
    });
    expect(kept.kept).toEqual([revision]);
    expect(kept.deleted).toEqual([]);
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({});

    // Once the active lease ends, a fresh grace starts instead of deleting immediately.
    const afterLease = await collectSessionSnapshots(storage, { now: 5_000, graceMs: 100 });
    expect(afterLease.pending).toEqual([revision]);
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
  });

  test("bounded incremental runs use a cursor and are idempotent", async () => {
    const storage = new MemoryStorage();
    const revisions: string[] = [];
    let stamp = 100;
    for (const name of ["first", "second", "third"]) {
      const quiz = quizWith(`game-${name}`, `Game ${name}`);
      revisions.push(await revisionOf(quiz));
      await savedSession(storage, quiz, stamp++);
    }
    revisions.sort();
    await clearSession(storage, 200);

    const first = await collectSessionSnapshots(storage, {
      now: 1_000,
      graceMs: 1_000,
      limit: 2,
    });
    expect(first.pending).toHaveLength(2);
    expect(first.deferred).toBe(1);
    expect(first.deleted).toEqual([]);

    const second = await collectSessionSnapshots(storage, {
      now: 1_001,
      graceMs: 1_000,
      limit: 2,
    });
    expect(second.pending).toEqual([revisions[2] as string]);
    expect(second.deferred).toBe(2);
    expect(second.deleted).toEqual([]);

    const third = await collectSessionSnapshots(storage, {
      now: 2_500,
      graceMs: 1_000,
      limit: 2,
    });
    expect(third.deleted.toSorted()).toEqual(revisions.slice(0, 2));
    expect(third.deferred).toBe(1);

    const fourth = await collectSessionSnapshots(storage, {
      now: 2_500,
      graceMs: 1_000,
      limit: 2,
    });
    expect(fourth.deleted).toEqual([revisions[2] as string]);
    expect(await storage.list(DATA_LAYOUT.sessionQuiz)).toEqual([]);
    const metadata = await storage.readText(DATA_LAYOUT.snapshotGc);
    expect(candidatesOf(metadata)).toEqual({});

    const repeat = await collectSessionSnapshots(storage, {
      now: 3_000,
      graceMs: 1_000,
      limit: 2,
    });
    expect(repeat).toEqual({ kept: [], pending: [], deleted: [], deferred: 0, ignored: 0 });
    expect(await storage.readText(DATA_LAYOUT.snapshotGc)).toBe(metadata);
  });

  test("ignores malformed snapshot names, handles aliases and skips GC metadata in legacy import", async () => {
    const storage = new MemoryStorage();
    await storage.writeTextAtomic("session-quiz/not-a-revision.json", "{}");
    await storage.writeTextAtomic("session-quiz/README.txt", "keep");
    const orphan = quizWith("orphan-game", "Orphan");
    const orphanRevision = await revisionOf(orphan);
    await savedSession(storage, orphan, 100);
    await clearSession(storage, 200);

    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
    const collected = await collectSessionSnapshots(storage, { now: 1_200, graceMs: 100 });
    expect(collected.deleted).toEqual([orphanRevision]);
    expect(collected.ignored).toBe(2);
    expect(await storage.readText("session-quiz/not-a-revision.json")).toBe("{}");
    expect(await storage.readText("session-quiz/README.txt")).toBe("keep");

    const migrated = new MemoryStorage();
    const oldId = "Legacy title";
    const legacyQuiz = quizWith(oldId, oldId, "Legacy question");
    await migrated.writeTextAtomic(`quizzes/${oldId}.json`, serializeQuizText(legacyQuiz));
    const legacySession = await savedSession(migrated, legacyQuiz, 100, true);
    const legacyRevision = await revisionOf(legacyQuiz);
    const report = await migrateLegacyData(migrated, {
      mintId: () => `q${"a".repeat(32)}`,
    });
    const newId = report.renamed[oldId] ?? "";
    expect(newId).toBe(`q${"a".repeat(32)}`);
    expect(await resolveStoredQuizId(migrated, oldId)).toBe(newId);

    const aliasGc = await collectSessionSnapshots(migrated, { now: 1_000, graceMs: 100 });
    expect(aliasGc.kept).toContain(legacyRevision);
    expect(await migrated.readText(sessionQuizPath(legacyRevision))).not.toBeNull();
    const loaded = await loadWorkspace(migrated);
    expect(loaded.session?.sessionId).toBe(legacySession.sessionId);
    expect(loaded.session?.quiz.id).toBe(newId);

    await migrated.writeTextAtomic(DATA_LAYOUT.snapshotGc, '{"v":1,"candidates":{}}');
    const legacyReport = await migrateLegacyData(migrated);
    expect(legacyReport.imported).toEqual([]);
    expect(legacyReport.skipped).toEqual([]);
    expect(await migrated.readText(DATA_LAYOUT.snapshotGc)).toBe('{"v":1,"candidates":{}}');
  });

  test("failed metadata write aborts deletion and stale/interrupted ledger entries stay safe", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("orphan", "Orphan");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });

    const failing = Object.create(storage) as MemoryStorage;
    failing.writeTextAtomic = async (path, text) => {
      if (path === DATA_LAYOUT.snapshotGc) throw new Error("metadata disk full");
      return storage.writeTextAtomic(path, text);
    };
    await expect(collectSessionSnapshots(failing, { now: 2_000, graceMs: 100 })).rejects.toThrow(
      "metadata disk full",
    );
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [revision]: 1_000,
    });

    const keptQuiz = quizWith("keep", "Keep");
    const keptRevision = await revisionOf(keptQuiz);
    await savedSession(storage, keptQuiz, 300);
    const missingRevision = "b".repeat(64);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({
        v: 1,
        candidates: { [keptRevision]: 0, [missingRevision]: 0, [revision]: 1_000 },
      }),
    );
    const staleLedger = await collectSessionSnapshots(storage, { now: 10_000, graceMs: 100 });
    expect(staleLedger.kept).toContain(keptRevision);
    expect(staleLedger.deleted).toEqual([revision]);
    expect(await storage.readText(sessionQuizPath(keptRevision))).not.toBeNull();
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({});
    expect((await loadWorkspace(storage)).session?.answeredCount).toBe(0);

    const interruptedQuiz = quizWith("interrupted", "Interrupted");
    const interruptedRevision = await revisionOf(interruptedQuiz);
    const game = GameSession.create(interruptedQuiz, ["A", "B"]);
    const failingCheckpoint = Object.create(storage) as MemoryStorage;
    failingCheckpoint.writeTextIfNewer = async () => {
      throw new Error("checkpoint disk full");
    };
    await expect(saveSession(failingCheckpoint, game, 400)).rejects.toThrow("checkpoint disk full");
    expect(await storage.readText(sessionQuizPath(interruptedRevision))).not.toBeNull();
    expect(await storage.readText(DATA_LAYOUT.session)).not.toContain(interruptedRevision);
    await collectSessionSnapshots(storage, { now: 20_000, graceMs: 100 });
    const interruptedGc = await collectSessionSnapshots(storage, { now: 20_200, graceMs: 100 });
    expect(interruptedGc.deleted).toContain(interruptedRevision);
    expect(await storage.readText(sessionQuizPath(interruptedRevision))).toBeNull();
  });

  test("a concurrent checkpoint save repairs a snapshot collected between its pre-check and commit", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("race-game", "Race game");
    const revision = await revisionOf(quiz);
    const original = GameSession.create(quiz, ["A", "B"]);
    original.openQuestion(0, 0);
    original.resolve(true);
    await saveSession(storage, original, 100);
    await clearSession(storage, 200);
    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });

    const session = GameSession.create(quiz, ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const gated = Object.create(storage) as MemoryStorage;
    const writeIfNewer = storage.writeTextIfNewer.bind(storage);
    gated.writeTextIfNewer = async (...args) => {
      gate.entered?.();
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return writeIfNewer(...args);
    };
    const pending = saveSession(gated, session, 300);
    await entered;
    const collected = await collectSessionSnapshots(storage, { now: 2_000, graceMs: 100 });
    expect(collected.deleted).toEqual([revision]);
    expect(await storage.readText(sessionQuizPath(revision))).toBeNull();
    gate.release?.();
    expect(await pending).toBe(true);
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    const loaded = await loadWorkspace(storage);
    expect(loaded.session?.sessionId).toBe(session.sessionId);
    expect(loaded.session?.answeredCount).toBe(1);
  });

  test("a checkpoint committed while GC removes the snapshot makes GC restore it", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("restore-race", "Restore race");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });

    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const wrapped = Object.create(storage) as MemoryStorage;
    const remove = storage.removeTextIfEqual.bind(storage);
    wrapped.removeTextIfEqual = async (path, expected) => {
      if (path === sessionQuizPath(revision)) {
        gate.entered?.();
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
      return remove(path, expected);
    };
    const pendingGc = collectSessionSnapshots(wrapped, { now: 2_000, graceMs: 100 });
    await entered;

    const writer = GameSession.create(quiz, ["A", "B"]);
    writer.openQuestion(0, 0);
    writer.resolve(true);
    expect(await saveSession(storage, writer, 300)).toBe(true);
    gate.release?.();
    const collected = await pendingGc;
    expect(collected.deleted).toEqual([]);
    expect(collected.kept).toContain(revision);
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    const loaded = await loadWorkspace(storage);
    expect(loaded.session?.sessionId).toBe(writer.sessionId);
    expect(loaded.session?.answeredCount).toBe(1);
  });

  test("backups exclude GC metadata and restored sessions keep their snapshots past old grace", async () => {
    const source = new MemoryStorage();
    const library = new QuizLibrary(source);
    const saved = await library.save(quizWith("", "Backup quiz"));
    const revision = await revisionOf(saved.quiz);
    await savedSession(source, saved.quiz, 100, true);
    await library.remove(saved.id);
    await source.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    const sourceSnapshot = await source.readText(sessionQuizPath(revision));
    expect(sourceSnapshot).toBeTruthy();
    await source.writeTextAtomic(sessionQuizQuarantinePath(revision), sourceSnapshot ?? "");

    const archive = await exportBackup(source);
    expect(Object.keys(unzipSync(archive.bytes))).not.toContain(DATA_LAYOUT.snapshotGc);
    expect(Object.keys(unzipSync(archive.bytes))).not.toContain(
      sessionQuizQuarantinePath(revision),
    );

    const target = new MemoryStorage();
    await target.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    await restoreBackup(target, archive.bytes);
    const collected = await collectSessionSnapshots(target, { now: 99_999_999, graceMs: 100 });
    expect(collected.kept).toContain(revision);
    expect(collected.deleted).toEqual([]);
    expect(await target.readText(sessionQuizPath(revision))).not.toBeNull();
    expect(candidatesOf(await target.readText(DATA_LAYOUT.snapshotGc))).toEqual({});
    expect((await loadWorkspace(target)).session?.answeredCount).toBe(1);
  });

  test("interleaved multi-writer runs merge ledger updates without dropping candidates", async () => {
    const storage = new MemoryStorage();
    const firstQuiz = quizWith("multi-first", "Multi first");
    const firstRevision = await revisionOf(firstQuiz);
    await savedSession(storage, firstQuiz, 100);
    await clearSession(storage, 150);

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { enter?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    let paused = false;
    const readText = storage.readText.bind(storage);
    gated.readText = async (path) => {
      if (!paused && path === DATA_LAYOUT.session) {
        paused = true;
        gate.enter?.();
        await released;
      }
      return readText(path);
    };

    const firstRun = collectSessionSnapshots(gated, { now: 1_000, graceMs: 500 });
    await entered;

    const secondQuiz = quizWith("multi-second", "Multi second");
    const secondRevision = await revisionOf(secondQuiz);
    await savedSession(storage, secondQuiz, 200);
    await clearSession(storage, 250);
    const secondRun = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 500 });
    expect(secondRun.pending.toSorted()).toEqual([firstRevision, secondRevision].toSorted());

    gate.release?.();
    const firstResult = await firstRun;
    expect(firstResult.pending).toEqual([firstRevision]);
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [firstRevision]: 1_000,
      [secondRevision]: 1_000,
    });

    const expired = await collectSessionSnapshots(storage, { now: 1_500, graceMs: 500 });
    expect(expired.deleted.toSorted()).toEqual([firstRevision, secondRevision].toSorted());
  });

  test("a stale GC run cannot resurrect a candidate cleared by a concurrent reference", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("stale-writer", "Stale writer");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 1_000 } }),
    );

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { enter?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    let paused = false;
    const readText = storage.readText.bind(storage);
    gated.readText = async (path) => {
      if (!paused && path === DATA_LAYOUT.session) {
        paused = true;
        gate.enter?.();
        await released;
      }
      return readText(path);
    };

    const staleRun = collectSessionSnapshots(gated, { now: 2_000, graceMs: 500 });
    await entered;

    await savedSession(storage, quiz, 300);
    const referenced = await collectSessionSnapshots(storage, { now: 2_000, graceMs: 500 });
    expect(referenced.kept).toEqual([revision]);
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({});
    await clearSession(storage, 400);

    gate.release?.();
    const staleResult = await staleRun;
    expect(staleResult.deleted).toEqual([]);
    expect(staleResult.pending).toEqual([revision]);
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({});

    const fresh = await collectSessionSnapshots(storage, { now: 2_001, graceMs: 500 });
    expect(fresh.pending).toEqual([revision]);
    expect(fresh.deleted).toEqual([]);
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [revision]: 2_001,
    });
    const expired = await collectSessionSnapshots(storage, { now: 2_501, graceMs: 500 });
    expect(expired.deleted).toEqual([revision]);
  });

  test("corrupt and hostile ledger JSON is ignored safely", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("hostile-ledger", "Hostile ledger");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    const hostile = [
      "{not json",
      "null",
      "[]",
      JSON.stringify({ v: 2, candidates: { [revision]: 0 } }),
      JSON.stringify({ v: 1, candidates: [] }),
      JSON.stringify({ v: 1, candidates: { [revision]: -5 } }),
      JSON.stringify({ v: 1, candidates: { [revision]: "0", __proto__: 0, bad: 0 } }),
      JSON.stringify({
        v: 1,
        candidates: { [revision]: "0" },
        cleared: { [revision]: -1, bad: 0 },
        cursor: "../escape",
      }),
      JSON.stringify({ v: 1, candidates: { [revision]: null }, cursor: 42 }),
      JSON.stringify({ v: 1, candidates: { [revision]: "0" }, cleared: [] }),
    ];
    for (const text of hostile) {
      await storage.writeTextAtomic(DATA_LAYOUT.snapshotGc, text);
      const result = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
      expect(result.deleted).toEqual([]);
      expect(result.pending).toEqual([revision]);
      expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    }
    const expired = await collectSessionSnapshots(storage, { now: 1_100, graceMs: 100 });
    expect(expired.deleted).toEqual([revision]);
  });

  test("a library save during snapshot removal keeps the matching snapshot", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("library-race", "Library race");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { enter?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const remove = storage.removeTextIfEqual.bind(storage);
    gated.removeTextIfEqual = async (path, expected) => {
      if (path === sessionQuizPath(revision)) {
        gate.enter?.();
        await released;
      }
      return remove(path, expected);
    };

    const pending = collectSessionSnapshots(gated, { now: 1_200, graceMs: 100 });
    await entered;
    const library = new QuizLibrary(storage);
    const saved = await library.save(quiz);
    expect(await revisionOf(saved.quiz)).toBe(revision);
    gate.release?.();
    const result = await pending;
    expect(result.deleted).toEqual([]);
    expect(result.kept).toContain(revision);
    expect(await storage.readText(sessionQuizPath(revision))).not.toBeNull();
    expect((await library.load(saved.id))?.title).toBe(quiz.title);
  });

  test("a post-commit snapshot repair failure is retryable with the same stamp", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("repair-retry", "Repair retry");
    const revision = await revisionOf(quiz);
    const session = GameSession.create(quiz, ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);

    const snapshotPath = sessionQuizPath(revision);
    const gated = Object.create(storage) as MemoryStorage;
    const writeAtomic = storage.writeTextAtomic.bind(storage);
    let failRepair = false;
    gated.writeTextAtomic = async (path, text) => {
      if (path === snapshotPath && failRepair) throw new Error("repair disk full");
      return writeAtomic(path, text);
    };
    const writeIfNewer = storage.writeTextIfNewer.bind(storage);
    let firstSessionWrite = true;
    gated.writeTextIfNewer = async (path, text, stamp, readStamp, guard) => {
      if (path === DATA_LAYOUT.session && firstSessionWrite) {
        firstSessionWrite = false;
        // Simulate GC collecting the snapshot between saveSession's verification and commit.
        await storage.remove(snapshotPath);
        const wrote = await writeIfNewer(path, text, stamp, readStamp, guard);
        failRepair = true;
        return wrote;
      }
      return writeIfNewer(path, text, stamp, readStamp, guard);
    };

    await expect(saveSession(gated, session, 100)).rejects.toThrow("repair disk full");
    expect(await storage.readText(DATA_LAYOUT.session)).not.toBeNull();
    expect(await storage.readText(snapshotPath)).toBeNull();

    // A same-stamp retry after wall-clock time moved must recognize the committed checkpoint.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(saveSession(gated, session, 100)).rejects.toThrow("repair disk full");
    expect(await storage.readText(snapshotPath)).toBeNull();

    failRepair = false;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await saveSession(gated, session, 100)).toBe(true);
    expect(await storage.readText(snapshotPath)).not.toBeNull();
    const loaded = (await loadWorkspace(storage)).session;
    expect(loaded?.sessionId).toBe(session.sessionId);
    expect(loaded?.answeredCount).toBe(1);
  });

  test("restored orphan snapshot gets fresh grace from restore time", async () => {
    const source = new MemoryStorage();
    const quiz = quizWith("restored-orphan", "Restored orphan");
    const revision = await revisionOf(quiz);
    await savedSession(source, quiz, 100);
    await clearSession(source, 200);
    const archive = await exportBackup(source);

    const target = new MemoryStorage();
    await target.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    await restoreBackup(target, archive.bytes, "local", 50_000);
    expect(await target.readText(sessionQuizPath(revision))).not.toBeNull();

    const fresh = await collectSessionSnapshots(target, { now: 50_000, graceMs: 1_000 });
    expect(fresh.deleted).toEqual([]);
    expect(fresh.pending).toEqual([revision]);
    const before = await collectSessionSnapshots(target, { now: 50_999, graceMs: 1_000 });
    expect(before.pending).toEqual([revision]);
    const after = await collectSessionSnapshots(target, { now: 51_000, graceMs: 1_000 });
    expect(after.deleted).toEqual([revision]);
  });

  test("restore repairs a restored snapshot collected before its checkpoint is written", async () => {
    const source = new MemoryStorage();
    const quiz = quizWith("restore-gc-race", "Restore GC race");
    const revision = await revisionOf(quiz);
    const session = await savedSession(source, quiz, 100, true);
    const archive = await exportBackup(source);

    const target = new MemoryStorage();
    const gated = Object.create(target) as MemoryStorage;
    const gate: { enter?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    let paused = false;
    const writeBytes = target.writeBytesAtomic.bind(target);
    gated.writeBytesAtomic = async (path, bytes) => {
      await writeBytes(path, bytes);
      if (!paused && path === sessionQuizPath(revision)) {
        paused = true;
        gate.enter?.();
        await released;
      }
    };

    const restoring = restoreBackup(gated, archive.bytes, "local", 10_000);
    await entered;
    // The checkpoint is not on disk yet; an expired sweep collects the just-restored snapshot.
    const collected = await collectSessionSnapshots(target, { now: 20_000, graceMs: 100 });
    expect(collected.deleted).toEqual([revision]);
    expect(await target.readText(sessionQuizPath(revision))).toBeNull();

    gate.release?.();
    const restored = await restoring;
    expect(restored.session).toBe(true);
    expect(await target.readText(sessionQuizPath(revision))).not.toBeNull();
    const loaded = await loadWorkspace(target);
    expect(loaded.session?.sessionId).toBe(session.sessionId);
    expect(loaded.session?.answeredCount).toBe(1);

    const kept = await collectSessionSnapshots(target, { now: 30_000, graceMs: 100 });
    expect(kept.kept).toEqual([revision]);
    expect(kept.deleted).toEqual([]);
    expect(await target.readText(sessionQuizPath(revision))).not.toBeNull();
  });

  test("wrapped batches advance the cursor past referenced leading snapshots", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const entries: { quiz: Quiz; revision: string }[] = [];
    let stamp = 100;
    for (const name of ["wrap-a", "wrap-b", "wrap-c"]) {
      const quiz = quizWith(name, `Wrap ${name}`);
      const revision = await revisionOf(quiz);
      await savedSession(storage, quiz, stamp++);
      entries.push({ quiz, revision });
    }
    entries.sort((left, right) => (left.revision < right.revision ? -1 : 1));
    const [first, second, third] = entries;
    if (!first || !second || !third) throw new Error("missing wrap entries");
    await library.save(first.quiz);
    await library.save(second.quiz);
    await clearSession(storage, 300);

    const run1 = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 500, limit: 2 });
    expect(run1.kept.toSorted()).toEqual([first.revision, second.revision].toSorted());
    expect(cursorOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toBe(second.revision);

    const run2 = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 500, limit: 2 });
    expect(run2.pending).toEqual([third.revision]);
    expect(cursorOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toBe(third.revision);

    const run3 = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 500, limit: 2 });
    expect(run3.kept.toSorted()).toEqual([first.revision, second.revision].toSorted());
    expect(cursorOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toBe(second.revision);

    const run4 = await collectSessionSnapshots(storage, { now: 1_500, graceMs: 500, limit: 2 });
    expect(run4.deleted).toEqual([third.revision]);
    expect(await storage.readText(sessionQuizPath(third.revision))).toBeNull();
  });

  test("concurrent initial ledger creation merges both first writers", async () => {
    const storage = new MemoryStorage();
    const revisions: string[] = [];
    let stamp = 100;
    for (const name of ["init-a", "init-b"]) {
      const quiz = quizWith(name, `Init ${name}`);
      revisions.push(await revisionOf(quiz));
      await savedSession(storage, quiz, stamp++);
    }
    await clearSession(storage, 300);
    revisions.sort();
    const firstRevision = revisions[0] as string;
    const secondRevision = revisions[1] as string;

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const writeAbsent = storage.writeTextIfAbsent.bind(storage);
    let paused = false;
    gated.writeTextIfAbsent = async (path, contents) => {
      if (!paused && path === DATA_LAYOUT.snapshotGc) {
        paused = true;
        gate.entered?.();
        await released;
      }
      return writeAbsent(path, contents);
    };

    const firstRun = collectSessionSnapshots(gated, { now: 1_000, graceMs: 500 });
    await entered;
    await rebaseSnapshotLedger(storage, [secondRevision], 1_000);
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [secondRevision]: 1_000,
    });
    gate.release?.();
    const result = await firstRun;
    expect(result.pending.toSorted()).toEqual([firstRevision, secondRevision].toSorted());
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [firstRevision]: 1_000,
      [secondRevision]: 1_000,
    });
  });

  test("gated exact ledger CAS conflict retries and merges without dropping updates", async () => {
    const storage = new MemoryStorage();
    const revisions: string[] = [];
    let stamp = 100;
    for (const name of ["cas-a", "cas-b"]) {
      const quiz = quizWith(name, `CAS ${name}`);
      revisions.push(await revisionOf(quiz));
      await savedSession(storage, quiz, stamp++);
    }
    await clearSession(storage, 300);
    revisions.sort();
    const firstRevision = revisions[0] as string;
    const secondRevision = revisions[1] as string;
    await storage.writeTextAtomic(DATA_LAYOUT.snapshotGc, '{"v":1,"candidates":{}}');

    const gated = Object.create(storage) as MemoryStorage;
    const writeNewer = storage.writeTextIfNewer.bind(storage);
    let forcedConflicts = 0;
    gated.writeTextIfNewer = async (path, contents, stampValue, readStamp, guard) => {
      if (path === DATA_LAYOUT.snapshotGc && forcedConflicts === 0) {
        await rebaseSnapshotLedger(storage, [secondRevision], 1_000);
        const wrote = await writeNewer(path, contents, stampValue, readStamp, guard);
        if (!wrote) forcedConflicts += 1;
        return wrote;
      }
      return writeNewer(path, contents, stampValue, readStamp, guard);
    };

    const result = await collectSessionSnapshots(gated, { now: 1_000, graceMs: 500, limit: 1 });
    expect(forcedConflicts).toBe(1);
    expect(result.pending).toEqual([firstRevision]);
    expect(candidatesOf(await storage.readText(DATA_LAYOUT.snapshotGc))).toEqual({
      [firstRevision]: 1_000,
      [secondRevision]: 1_000,
    });
  });

  test("a corrupt old snapshot being repaired by a concurrent save is not resurrected", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("corrupt-save", "Corrupt save");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    const path = sessionQuizPath(revision);
    await storage.writeTextAtomic(path, '{"schema":1,"revision":"bad"}');
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const removeEqual = storage.removeTextIfEqual.bind(storage);
    gated.removeTextIfEqual = async (target, expected) => {
      if (target === path) {
        gate.entered?.();
        await released;
      }
      return removeEqual(target, expected);
    };

    const pendingGc = collectSessionSnapshots(gated, { now: 1_000, graceMs: 100 });
    await entered;
    const writer = GameSession.create(quiz, ["A", "B"]);
    writer.openQuestion(0, 0);
    writer.resolve(true);
    expect(await saveSession(storage, writer, 300)).toBe(true);
    const repaired = await storage.readText(path);
    expect(await isSnapshotTextFor(repaired, revision)).toBe(true);
    gate.release?.();
    const collected = await pendingGc;
    expect(collected.deleted).toEqual([]);
    expect(collected.kept).toContain(revision);
    expect(await storage.readText(path)).not.toBe('{"schema":1,"revision":"bad"}');
    expect(await isSnapshotTextFor(await storage.readText(path), revision)).toBe(true);
    expect((await loadWorkspace(storage)).session?.answeredCount).toBe(1);
  });

  test("a corrupt old snapshot replaced by a concurrent restore keeps the restored bytes", async () => {
    const source = new MemoryStorage();
    const quiz = quizWith("corrupt-restore", "Corrupt restore");
    const revision = await revisionOf(quiz);
    const session = await savedSession(source, quiz, 100, true);
    const archive = await exportBackup(source);

    const target = new MemoryStorage();
    const path = sessionQuizPath(revision);
    await target.writeTextAtomic(path, "not a snapshot");
    await target.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    const gated = Object.create(target) as MemoryStorage;
    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const removeEqual = target.removeTextIfEqual.bind(target);
    gated.removeTextIfEqual = async (targetPath, expected) => {
      if (targetPath === path) {
        gate.entered?.();
        await released;
      }
      return removeEqual(targetPath, expected);
    };

    const pendingGc = collectSessionSnapshots(gated, { now: 20_000, graceMs: 100 });
    await entered;
    await restoreBackup(target, archive.bytes, "local", 10_000);
    const restored = await target.readText(path);
    expect(await isSnapshotTextFor(restored, revision)).toBe(true);
    gate.release?.();
    const collected = await pendingGc;
    expect(collected.deleted).toEqual([]);
    expect(collected.kept).toContain(revision);
    expect(await target.readText(path)).toBe(restored);
    const loaded = await loadWorkspace(target);
    expect(loaded.session?.sessionId).toBe(session.sessionId);
    expect(loaded.session?.answeredCount).toBe(1);
  });

  test("reconstructs a valid snapshot from the library when a corrupt old one is collected", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    const quiz = quizWith("corrupt-library", "Corrupt library");
    const revision = await revisionOf(quiz);
    await savedSession(storage, quiz, 100);
    await clearSession(storage, 200);
    const path = sessionQuizPath(revision);
    await storage.writeTextAtomic(path, "tampered");
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const removeEqual = storage.removeTextIfEqual.bind(storage);
    gated.removeTextIfEqual = async (target, expected) => {
      if (target === path) {
        gate.entered?.();
        await released;
      }
      return removeEqual(target, expected);
    };

    const pendingGc = collectSessionSnapshots(gated, { now: 1_000, graceMs: 100 });
    await entered;
    const saved = await library.save(quiz);
    expect(await revisionOf(saved.quiz)).toBe(revision);
    gate.release?.();
    const collected = await pendingGc;
    expect(collected.deleted).toEqual([]);
    expect(collected.kept).toContain(revision);
    expect(await isSnapshotTextFor(await storage.readText(path), revision)).toBe(true);
  });

  test("a restore write failure after removal keeps a quarantine copy for the next maintenance run", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("quarantine-fail", "Quarantine fail");
    const revision = await revisionOf(quiz);
    const session = await savedSession(storage, quiz, 100, true);
    const sessionText = await storage.readText(DATA_LAYOUT.session);
    if (sessionText === null) throw new Error("missing session");
    await clearSession(storage, 200);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    const path = sessionQuizPath(revision);
    const quarantinePath = sessionQuizQuarantinePath(revision);

    const gated = Object.create(storage) as MemoryStorage;
    const removeEqual = storage.removeTextIfEqual.bind(storage);
    const writeIfAbsent = storage.writeTextIfAbsent.bind(storage);
    gated.removeTextIfEqual = async (target, expected) => {
      const removed = await removeEqual(target, expected);
      if (removed && target === path) {
        // A concurrent checkpoint commits while the snapshot is being removed.
        await storage.writeTextAtomic(DATA_LAYOUT.session, sessionText);
      }
      return removed;
    };
    gated.writeTextIfAbsent = async (target, contents) => {
      if (target === path) throw new Error("restore disk full");
      return writeIfAbsent(target, contents);
    };

    await expect(collectSessionSnapshots(gated, { now: 1_000, graceMs: 100 })).rejects.toThrow(
      "restore disk full",
    );
    expect(await storage.readText(path)).toBeNull();
    expect(await isSnapshotTextFor(await storage.readText(quarantinePath), revision)).toBe(true);

    const recovered = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
    expect(recovered.kept).toContain(revision);
    expect(recovered.deleted).toEqual([]);
    expect(await isSnapshotTextFor(await storage.readText(path), revision)).toBe(true);
    // A referenced quarantine copy stays until a scan confirms it unreferenced.
    expect(await isSnapshotTextFor(await storage.readText(quarantinePath), revision)).toBe(true);
    const loaded = await loadWorkspace(storage);
    expect(loaded.session?.sessionId).toBe(session.sessionId);
    expect(loaded.session?.answeredCount).toBe(1);

    await clearSession(storage, 2_000);
    await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
    expect(await storage.readText(quarantinePath)).toBeNull();
  });

  test("a crash after snapshot removal is recovered from quarantine on the next maintenance run", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("quarantine-crash", "Quarantine crash");
    const revision = await revisionOf(quiz);
    const session = await savedSession(storage, quiz, 100, true);
    const sessionText = await storage.readText(DATA_LAYOUT.session);
    if (sessionText === null) throw new Error("missing session");
    await clearSession(storage, 200);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    const path = sessionQuizPath(revision);
    const quarantinePath = sessionQuizQuarantinePath(revision);

    const crashing = Object.create(storage) as MemoryStorage;
    const removeEqual = storage.removeTextIfEqual.bind(storage);
    crashing.removeTextIfEqual = async (target, expected) => {
      const removed = await removeEqual(target, expected);
      if (removed && target === path) {
        // Simulate a crash after removal and a concurrent checkpoint write: no post-check runs.
        await storage.writeTextAtomic(DATA_LAYOUT.session, sessionText);
        throw new Error("process killed");
      }
      return removed;
    };
    await expect(collectSessionSnapshots(crashing, { now: 1_000, graceMs: 100 })).rejects.toThrow(
      "process killed",
    );
    expect(await storage.readText(path)).toBeNull();
    expect(await isSnapshotTextFor(await storage.readText(quarantinePath), revision)).toBe(true);
    // The checkpoint can still load the verified quarantine copy before maintenance restores it.
    expect((await loadWorkspace(storage)).session?.sessionId).toBe(session.sessionId);

    const restarted = new MemoryStorage();
    for (const [name, bytes] of storage.files) restarted.files.set(name, bytes.slice());
    const recovered = await collectSessionSnapshots(restarted, { now: 1_100, graceMs: 100 });
    expect(recovered.kept).toContain(revision);
    expect(recovered.deleted).toEqual([]);
    expect(await isSnapshotTextFor(await restarted.readText(path), revision)).toBe(true);
    expect(await isSnapshotTextFor(await restarted.readText(quarantinePath), revision)).toBe(true);
    const loaded = await loadWorkspace(restarted);
    expect(loaded.session?.sessionId).toBe(session.sessionId);
    expect(loaded.session?.answeredCount).toBe(1);
    expect(loaded.session?.teams[0]?.score).toBe(100);

    await clearSession(restarted, 2_000);
    await collectSessionSnapshots(restarted, { now: 1_100, graceMs: 100 });
    expect(await restarted.readText(quarantinePath)).toBeNull();
  });

  test("concurrent referenced recovery never removes quarantine before an in-flight removal restores", async () => {
    const storage = new MemoryStorage();
    const quiz = quizWith("quarantine-race", "Quarantine race");
    const revision = await revisionOf(quiz);
    const session = await savedSession(storage, quiz, 100, true);
    const sessionText = await storage.readText(DATA_LAYOUT.session);
    if (sessionText === null) throw new Error("missing session");
    await clearSession(storage, 200);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({ v: 1, candidates: { [revision]: 0 } }),
    );
    const path = sessionQuizPath(revision);
    const quarantinePath = sessionQuizQuarantinePath(revision);

    const gated = Object.create(storage) as MemoryStorage;
    const gate: { entered?: () => void; release?: () => void } = {};
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const removeEqual = storage.removeTextIfEqual.bind(storage);
    gated.removeTextIfEqual = async (target, expected) => {
      if (target === path) {
        gate.entered?.();
        await released;
      }
      return removeEqual(target, expected);
    };
    const writeIfAbsent = storage.writeTextIfAbsent.bind(storage);
    gated.writeTextIfAbsent = async (target, contents) => {
      if (target === path) throw new Error("restore disk full");
      return writeIfAbsent(target, contents);
    };

    // A writes quarantine, then pauses before removing the old primary snapshot.
    const writerA = collectSessionSnapshots(gated, { now: 1_000, graceMs: 100 });
    await entered;
    expect(await isSnapshotTextFor(await storage.readText(path), revision)).toBe(true);
    expect(await isSnapshotTextFor(await storage.readText(quarantinePath), revision)).toBe(true);

    // A concurrent checkpoint commits while A is paused; B recovery sees primary present.
    await storage.writeTextAtomic(DATA_LAYOUT.session, sessionText);
    const readerB = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
    expect(readerB.kept).toContain(revision);
    expect(await isSnapshotTextFor(await storage.readText(quarantinePath), revision)).toBe(true);

    // A resumes: removes primary, then its restore fails.
    gate.release?.();
    await expect(writerA).rejects.toThrow("restore disk full");
    expect(await storage.readText(path)).toBeNull();
    expect(await isSnapshotTextFor(await storage.readText(quarantinePath), revision)).toBe(true);

    const recovered = await collectSessionSnapshots(storage, { now: 1_000, graceMs: 100 });
    expect(recovered.kept).toContain(revision);
    expect(await isSnapshotTextFor(await storage.readText(path), revision)).toBe(true);
    expect((await loadWorkspace(storage)).session?.sessionId).toBe(session.sessionId);
  });

  test("scans the library at most once per phase for a multi-snapshot stale batch", async () => {
    const storage = new MemoryStorage();
    const library = new QuizLibrary(storage);
    await library.save(quizWith("", "Library scan quiz"));
    const stale: string[] = [];
    let stamp = 100;
    for (const name of ["scan-a", "scan-b", "scan-c", "scan-d"]) {
      const quiz = quizWith(name, `Scan ${name}`);
      stale.push(await revisionOf(quiz));
      await savedSession(storage, quiz, stamp++);
    }
    await clearSession(storage, 300);
    await storage.writeTextAtomic(
      DATA_LAYOUT.snapshotGc,
      JSON.stringify({
        v: 1,
        candidates: Object.fromEntries(stale.map((revision) => [revision, 0])),
      }),
    );

    const counted = Object.create(storage) as MemoryStorage;
    const readText = storage.readText.bind(storage);
    let libraryReads = 0;
    counted.readText = async (path) => {
      if (path.startsWith(`${DATA_LAYOUT.quizzes}/`)) libraryReads += 1;
      return readText(path);
    };
    const result = await collectSessionSnapshots(counted, { now: 1_000, graceMs: 100 });
    expect(result.deleted.toSorted()).toEqual(stale.toSorted());
    // Initial reference scan plus one post-removal scan, not two scans per stale snapshot.
    expect(libraryReads).toBe(2);
  });
});
