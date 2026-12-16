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
import { clearSession, loadWorkspace, saveSession, sessionQuizPath } from "./persistence";
import { collectSessionSnapshots, DEFAULT_SNAPSHOT_GRACE_MS } from "./snapshot-gc";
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
    const remove = storage.remove.bind(storage);
    wrapped.remove = async (path) => {
      if (path === sessionQuizPath(revision)) {
        gate.entered?.();
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
      return remove(path);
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

    const archive = await exportBackup(source);
    expect(Object.keys(unzipSync(archive.bytes))).not.toContain(DATA_LAYOUT.snapshotGc);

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
});
