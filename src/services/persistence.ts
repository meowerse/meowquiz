import { DATA_LAYOUT, type StorageAdapter, type WriteGuard } from "../contracts/storage";
import type { Quiz } from "../contracts/quiz";
import { contentHash } from "../core/content-hash";
import { makeId } from "../core/ids";
import { parseQuiz, serializeQuiz, validateStructure } from "../core/quiz";
import { GameSession, isQuizRevision } from "../core/session";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  serializeSettings,
  type Settings,
} from "../core/settings";
import { createSaveQueue, type Journal, type SaveQueue } from "./save-queue";

export interface Workspace {
  settings: Settings;
  session: GameSession | null;
  /** Stamps stored on disk at load: the floor for new save-queue stamps. */
  stamps: { settings: number; session: number };
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `savedAt`: the save-queue stamp inside settings.json / session.json (see save-queue.ts). */
export function stampOf(text: string | null): number {
  const raw = parseJson(text);
  const stamp =
    typeof raw === "object" && raw !== null ? (raw as { savedAt?: unknown }).savedAt : 0;
  return typeof stamp === "number" && Number.isFinite(stamp) ? stamp : 0;
}

/** Immutable quiz snapshot path, content-addressed by the checkpoint's revision. */
export function sessionQuizPath(revision: string): string {
  if (!isQuizRevision(revision)) throw new Error("invalid quiz revision");
  return `${DATA_LAYOUT.sessionQuiz}/${revision}.json`;
}

/** Quarantine path for a validated snapshot copy held before GC deletion. */
export function sessionQuizQuarantinePath(revision: string): string {
  if (!isQuizRevision(revision)) throw new Error("invalid quiz revision");
  return `${DATA_LAYOUT.sessionQuizQuarantine}/${revision}.json`;
}

const revisions = new WeakMap<GameSession, Promise<string>>();

/** SHA-256 of the canonical quiz content, computed once per GameSession. */
function quizRevisionOf(session: GameSession): Promise<string> {
  let pending = revisions.get(session);
  if (!pending) {
    pending = contentHash(serializeQuiz(session.quiz)).catch((error: unknown) => {
      revisions.delete(session);
      throw error;
    });
    revisions.set(session, pending);
  }
  return pending;
}

interface QuizSnapshot {
  schema: 1;
  revision: string;
  quiz: ReturnType<typeof serializeQuiz>;
}

async function parseSnapshot(raw: unknown, quizId: string, revision: string): Promise<Quiz | null> {
  if (
    !isRecord(raw) ||
    raw.schema !== 1 ||
    raw.revision !== revision ||
    !isRecord(raw.quiz) ||
    !isQuizRevision(revision)
  ) {
    return null;
  }
  const quiz = parseQuiz(raw.quiz, quizId);
  if (quiz.id !== quizId) return null;
  if (validateStructure(quiz).length > 0) return null;
  if ((await contentHash(serializeQuiz(quiz))) !== revision) return null;
  return quiz;
}

/** Reads and fully verifies the immutable snapshot, without library fallback. */
async function readSnapshotOnly(
  storage: StorageAdapter,
  quizId: string,
  revision: string,
): Promise<Quiz | null> {
  if (!isQuizRevision(revision)) return null;
  try {
    const raw = parseJson(await storage.readText(sessionQuizPath(revision)));
    return await parseSnapshot(raw, quizId, revision);
  } catch {
    return null;
  }
}

async function ensureQuizSnapshot(
  storage: StorageAdapter,
  session: GameSession,
  revision: string,
): Promise<string> {
  const path = sessionQuizPath(revision);
  // Check the expected path directly: corrupted or tampered snapshots are repaired atomically.
  try {
    const existing = await storage.readText(path);
    if (
      existing !== null &&
      (await parseSnapshot(parseJson(existing), session.quiz.id, revision)) !== null
    ) {
      return existing;
    }
  } catch {
    // Fall through to an atomic rewrite; the write below reports any real storage failure.
  }
  const snapshot: QuizSnapshot = {
    schema: 1,
    revision,
    quiz: serializeQuiz(session.quiz),
  };
  const text = JSON.stringify(snapshot);
  await storage.writeTextAtomic(path, text);
  return text;
}

async function readQuarantinedSnapshotOnly(
  storage: StorageAdapter,
  quizId: string,
  revision: string,
): Promise<Quiz | null> {
  if (!isQuizRevision(revision)) return null;
  try {
    const raw = parseJson(await storage.readText(sessionQuizQuarantinePath(revision)));
    return await parseSnapshot(raw, quizId, revision);
  } catch {
    return null;
  }
}

/** Primary snapshot or GC quarantine copy; rechecks primary after a quarantine miss. */
async function readSnapshotOrQuarantine(
  storage: StorageAdapter,
  quizId: string,
  revision: string,
): Promise<Quiz | null> {
  const primary = await readSnapshotOnly(storage, quizId, revision);
  if (primary) return primary;
  const quarantined = await readQuarantinedSnapshotOnly(storage, quizId, revision);
  if (quarantined) return quarantined;
  // A concurrent recovery may restore primary then purge quarantine between the first read and
  // the quarantine read; one recheck keeps that transient state loadable.
  return readSnapshotOnly(storage, quizId, revision);
}

/** Snapshot first; GC quarantine next; then only an exact-hash library copy may substitute. */
async function readSnapshotQuiz(
  storage: StorageAdapter,
  quizId: string,
  revision: string,
): Promise<Quiz | null> {
  if (!isQuizRevision(revision)) return null;
  const snapshot = await readSnapshotOrQuarantine(storage, quizId, revision);
  if (snapshot) return snapshot;
  try {
    const id = makeId(quizId);
    if (!id) return null;
    const raw = parseJson(await storage.readText(`${DATA_LAYOUT.quizzes}/${id}.json`));
    if (raw !== null) {
      const quiz = parseQuiz(raw, quizId);
      if (quiz.id !== quizId || validateStructure(quiz).length > 0) return null;
      if ((await contentHash(serializeQuiz(quiz))) === revision) return quiz;
    }
  } catch {
    // unreadable library quiz cannot resurrect this save
  }
  return null;
}

async function sessionFromText(
  storage: StorageAdapter,
  text: string | null,
): Promise<GameSession | null> {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.deleted === true || raw.schema !== 1) return null;
  if ("checkpoint" in raw) {
    const checkpoint = raw.checkpoint;
    if (!isRecord(checkpoint) || checkpoint.version !== 1) return null;
    const quizId = checkpoint.quizId;
    const revision = checkpoint.quizRevision;
    if (typeof quizId !== "string" || typeof revision !== "string" || !isQuizRevision(revision)) {
      return null;
    }
    const quiz = await readSnapshotQuiz(storage, quizId, revision);
    if (!quiz) return null;
    return GameSession.fromCheckpoint(checkpoint, quiz);
  }
  return GameSession.fromState(raw);
}

/** Reads the saved game in either the compact checkpoint or legacy embedded-quiz envelope. */
export async function readSavedSession(storage: StorageAdapter): Promise<GameSession | null> {
  return sessionFromText(storage, await storage.readText(DATA_LAYOUT.session));
}

const generations = new WeakMap<GameSession, number>();
/** A game that reaches the verdict advances its generation: copies loaded before it are stale. */
const finishedGenerations = new WeakSet<GameSession>();

/** Optional adapters retain compatibility; their read/write fallback is not cross-process CAS. */
export async function writeIfNewer(
  storage: StorageAdapter,
  path: string,
  text: string,
  stamp: number,
  readStamp = stampOf,
  guard: WriteGuard = { kind: "saved_at" },
): Promise<boolean> {
  if (storage.writeTextIfNewer) {
    return storage.writeTextIfNewer(path, text, stamp, readStamp, guard);
  }
  if (readStamp(await storage.readText(path)) >= stamp) return false;
  await storage.writeTextAtomic(path, text);
  return true;
}

export const stamped = (json: string, stamp: number): string =>
  stamp > 0 ? JSON.stringify({ ...(parseJson(json) as object), savedAt: stamp }) : json;

/**
 * Synchronous copy of the newest unsaved settings and session. A reload can kill an in-flight
 * IndexedDB transaction; localStorage survives it. Keyed by data scope so an account's pending
 * value never replays into another root. A newer journal entry never gets overwritten by an
 * older tab's delayed write; the session journal keeps the full state because its snapshot write
 * is asynchronous, and replay writes snapshot then checkpoint through the normal save path.
 */
const journalKey = (scope: string): string => `meowquiz:journal:${encodeURIComponent(scope)}`;
const sessionJournalKey = (scope: string): string => `${journalKey(scope)}:session`;
/** Pre-hashed builds keyed journals directly by the raw account subject (or `local`). */
const legacyJournalKey = (scope: string): string => `meowquiz:journal:${scope}`;
const legacySessionJournalKey = (scope: string): string => `${legacyJournalKey(scope)}:session`;

/** Journals start with `"stamp"`: compare it without parsing a large quiz/session payload. */
function journalStamp(text: string | null): number {
  if (text === null) return 0;
  const match = /^\s*\{\s*"stamp"\s*:\s*(-?\d+(?:\.\d+)?)(?:\s*[,}])/.exec(text.slice(0, 96));
  if (match) {
    const stamp = Number(match[1]);
    if (Number.isFinite(stamp)) return stamp;
  }
  const held = parseJson(text) as { stamp?: unknown } | null;
  return typeof held?.stamp === "number" && Number.isFinite(held.stamp) ? held.stamp : 0;
}

function writeJournal(key: string, stamp: number, value: unknown): void {
  let held = 0;
  try {
    held = journalStamp(localStorage.getItem(key));
  } catch {
    // storage blocked: setItem below reports the same failure
  }
  if (held >= stamp) return;
  localStorage.setItem(key, JSON.stringify(value));
}

function clearJournal(key: string, stamp: number): void {
  try {
    const held = journalStamp(localStorage.getItem(key));
    if (held <= stamp) localStorage.removeItem(key);
  } catch {
    // storage blocked: nothing was journaled either
  }
}

export function settingsJournal(scope: string): Journal<Settings> {
  const key = journalKey(scope);
  return {
    put: (stamp, value) => writeJournal(key, stamp, { stamp, text: serializeSettings(value) }),
    clear: (stamp) => clearJournal(key, stamp),
  };
}

function sessionJournal(scope: string): Journal<GameSession | null> {
  const key = sessionJournalKey(scope);
  return {
    put: (stamp, value) =>
      writeJournal(
        key,
        stamp,
        value === null
          ? { stamp, deleted: true }
          : {
              stamp,
              generation: advanceGeneration(value, stamp),
              state: value.toState(),
            },
      ),
    clear: (stamp) => clearJournal(key, stamp),
  };
}

/** Moves a raw-subject journal to the hashed account scope, keeping the newer entry. */
export function migrateLegacyJournal(scope: string, legacyScope: string): void {
  if (
    !scope ||
    !legacyScope ||
    scope === "local" ||
    legacyScope === "local" ||
    scope === legacyScope
  )
    return;
  try {
    for (const [target, source] of [
      [journalKey(scope), legacyJournalKey(legacyScope)],
      [sessionJournalKey(scope), legacySessionJournalKey(legacyScope)],
    ] as const) {
      const legacy = localStorage.getItem(source);
      if (legacy === null) continue;
      if (journalStamp(legacy) > journalStamp(localStorage.getItem(target))) {
        localStorage.setItem(target, legacy);
      }
      localStorage.removeItem(source);
    }
  } catch {
    // blocked
  }
}

/** A restore removes settings and session: journal entries from before it must never replay. */
export function dropJournal(scope: string, legacyScope?: string): void {
  try {
    localStorage.removeItem(journalKey(scope));
    localStorage.removeItem(sessionJournalKey(scope));
    if (legacyScope && scope !== "local" && legacyScope !== "local" && legacyScope !== scope) {
      localStorage.removeItem(legacyJournalKey(legacyScope));
      localStorage.removeItem(legacySessionJournalKey(legacyScope));
    }
  } catch {
    // blocked
  }
}

function readJournal(scope: string): { stamp: number; text: string } | null {
  try {
    const held = parseJson(localStorage.getItem(journalKey(scope))) as {
      stamp?: unknown;
      text?: unknown;
    } | null;
    return typeof held?.stamp === "number" && typeof held.text === "string"
      ? { stamp: held.stamp, text: held.text }
      : null;
  } catch {
    return null;
  }
}

function readSessionJournal(scope: string): {
  stamp: number;
  deleted: boolean;
  generation?: number;
  state: unknown;
} | null {
  try {
    const held = parseJson(localStorage.getItem(sessionJournalKey(scope))) as {
      stamp?: unknown;
      deleted?: unknown;
      generation?: unknown;
      state?: unknown;
    } | null;
    if (typeof held?.stamp !== "number" || !Number.isFinite(held.stamp)) return null;
    return {
      stamp: held.stamp,
      deleted: held.deleted === true,
      ...(typeof held.generation === "number" ? { generation: held.generation } : {}),
      state: held.state,
    };
  } catch {
    return null;
  }
}

async function storedSessionHealthy(
  storage: StorageAdapter,
  text: string | null,
): Promise<boolean> {
  if (text === null) return false;
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.schema !== 1) return false;
  if (raw.deleted === true) return true;
  if ("checkpoint" in raw) {
    const checkpoint = raw.checkpoint;
    if (!isRecord(checkpoint) || checkpoint.version !== 1) return false;
    const quizId = checkpoint.quizId;
    const revision = checkpoint.quizRevision;
    if (typeof quizId !== "string" || typeof revision !== "string" || !isQuizRevision(revision)) {
      return false;
    }
    const quiz = await readSnapshotOrQuarantine(storage, quizId, revision);
    return quiz !== null && GameSession.fromCheckpoint(checkpoint, quiz) !== null;
  }
  return GameSession.fromState(raw) !== null;
}

async function replaySessionJournal(
  storage: StorageAdapter,
  scope: string,
  storedText: string | null,
): Promise<string | null> {
  const held = readSessionJournal(scope);
  if (!held) return storedText;
  const key = sessionJournalKey(scope);
  const storedStamp = stampOf(storedText);
  if (held.stamp <= storedStamp) {
    // A checkpoint whose snapshot was lost/corrupted still needs its journal to repair health;
    // keep the journal until the stored checkpoint is verified healthy.
    if (
      storedText !== null &&
      !held.deleted &&
      !(await storedSessionHealthy(storage, storedText))
    ) {
      const session = GameSession.fromState(held.state);
      const storedRaw = parseJson(storedText);
      const identity = storedSessionIdentity(storedRaw);
      if (
        session &&
        identity?.sessionId === session.sessionId &&
        identity.quizId === session.quiz.id
      ) {
        if (held.generation !== undefined) generations.set(session, held.generation);
        if (session.isFinished()) finishedGenerations.add(session);
        if (held.stamp === storedStamp) {
          // Repair must overwrite an equal-stamp unhealthy file, so advance past the stored stamp.
          await saveSession(storage, session, Math.max(held.stamp, storedStamp) + 1);
        } else {
          const revision = await quizRevisionOf(session);
          if (storedCheckpointRevision(storedRaw) !== revision) {
            throw new Error("session journal repair did not restore the session");
          }
          // A newer checkpoint may be a committed equal-stamp repair whose post-commit snapshot
          // write failed. Restore only its snapshot from the journal, never its checkpoint.
          await ensureQuizSnapshot(storage, session, revision);
        }
        const repaired = await storage.readText(DATA_LAYOUT.session);
        if (!(await storedSessionHealthy(storage, repaired))) {
          throw new Error("session journal repair did not restore the session");
        }
        clearJournal(key, held.stamp);
        return repaired;
      }
    }
    clearJournal(key, held.stamp);
    return storedText;
  }
  if (held.deleted) {
    if (storedText !== null) {
      // Replay is a plain compare-and-set: unlike clearSession(), never bump past a newer
      // concurrent save that committed after this journaled deletion was produced.
      const tombstone = JSON.stringify({ savedAt: held.stamp, deleted: true });
      const wrote = await writeIfNewer(storage, DATA_LAYOUT.session, tombstone, held.stamp);
      if (!wrote) {
        clearJournal(key, held.stamp);
        return await storage.readText(DATA_LAYOUT.session);
      }
    }
    clearJournal(key, held.stamp);
    return await storage.readText(DATA_LAYOUT.session);
  }
  const session = GameSession.fromState(held.state);
  if (!session) {
    clearJournal(key, held.stamp);
    return storedText;
  }
  if (held.generation !== undefined) generations.set(session, held.generation);
  if (session.isFinished()) finishedGenerations.add(session);
  // Propagate replay write failures: the UI must not load stale disk state and autosave over
  // the newer journal. The journal stays for the next load.
  await saveSession(storage, session, held.stamp);
  clearJournal(key, held.stamp);
  return await storage.readText(DATA_LAYOUT.session);
}

export async function loadWorkspace(
  storage: StorageAdapter,
  scope?: string,
  legacyScope?: string,
): Promise<Workspace> {
  if (scope && legacyScope) migrateLegacyJournal(scope, legacyScope);
  let settingsText = await storage.readText(DATA_LAYOUT.settings);
  const held = scope ? readJournal(scope) : null;
  if (scope && held) {
    // The previous page died before its write committed: finish it (newer stamp wins), else drop it.
    await writeIfNewer(storage, DATA_LAYOUT.settings, stamped(held.text, held.stamp), held.stamp);
    settingsText = await storage.readText(DATA_LAYOUT.settings);
    settingsJournal(scope).clear(held.stamp);
  }
  const settings = normalizeSettings(parseJson(settingsText) ?? DEFAULT_SETTINGS);
  let sessionText = await storage.readText(DATA_LAYOUT.session);
  if (scope) sessionText = await replaySessionJournal(storage, scope, sessionText);
  const raw = parseJson(sessionText) as { deleted?: boolean; sessionGeneration?: number } | null;
  const session = await sessionFromText(storage, sessionText);
  if (session) generations.set(session, raw?.sessionGeneration ?? stampOf(sessionText));
  return {
    settings,
    session,
    stamps: { settings: stampOf(settingsText), session: stampOf(sessionText) },
  };
}

export async function saveSettings(
  storage: StorageAdapter,
  settings: Settings,
  stamp = 0,
): Promise<void> {
  await storage.writeTextAtomic(DATA_LAYOUT.settings, stamped(serializeSettings(settings), stamp));
}

/** Identity of a stored session envelope (checkpoint or legacy), ignoring tombstones. */
function storedSessionIdentity(raw: unknown): { sessionId: string; quizId: string } | null {
  if (!isRecord(raw) || raw.deleted === true || raw.schema !== 1) return null;
  const source = "checkpoint" in raw && isRecord(raw.checkpoint) ? raw.checkpoint : raw;
  const sessionId = source.sessionId;
  const quizId = source.quizId;
  return typeof sessionId === "string" && typeof quizId === "string" ? { sessionId, quizId } : null;
}

function storedCheckpointRevision(raw: unknown): string | null {
  if (!isRecord(raw) || raw.deleted === true || raw.schema !== 1) return null;
  const checkpoint = raw.checkpoint;
  if (!isRecord(checkpoint) || checkpoint.version !== 1) return null;
  return typeof checkpoint.quizRevision === "string" && isQuizRevision(checkpoint.quizRevision)
    ? checkpoint.quizRevision
    : null;
}

/** Session generation prevents a stale tab's *later* edits from reviving a deleted/replaced game. */
function advanceGeneration(session: GameSession, stamp: number): number {
  let generation = generations.get(session) ?? stamp;
  // Finishing is irreversible for other copies, but this tab may still undo its final answer.
  if (session.isFinished() && !finishedGenerations.has(session)) {
    generation += 1;
    finishedGenerations.add(session);
  }
  generations.set(session, generation);
  return generation;
}

function serializeSession(
  session: GameSession,
  stamp: number,
  quizRevision: string,
  quizId = session.quiz.id,
): string {
  const generation = advanceGeneration(session, stamp);
  return JSON.stringify({
    schema: 1,
    checkpoint: { ...session.toCheckpoint(quizRevision, stamp), quizId },
    sessionGeneration: generation,
    savedAt: stamp,
  });
}

export async function saveSession(
  storage: StorageAdapter,
  session: GameSession,
  stamp = Date.now(),
): Promise<boolean> {
  const revision = await quizRevisionOf(session);
  const snapshotPath = sessionQuizPath(revision);
  // The snapshot commits before the checkpoint that references it.
  const snapshotText = await ensureQuizSnapshot(storage, session, revision);
  // A library rename retargeted the stored quizId: a stale copy follows it instead of reverting.
  const stored = parseJson(await storage.readText(DATA_LAYOUT.session));
  const identity = storedSessionIdentity(stored);
  const quizId =
    identity?.sessionId === session.sessionId && identity.quizId !== session.quiz.id
      ? identity.quizId
      : session.quiz.id;
  const text = serializeSession(session, stamp, revision, quizId);
  const generation = generations.get(session) ?? stamp;
  const wrote = await writeIfNewer(
    storage,
    DATA_LAYOUT.session,
    text,
    stamp,
    (current) => {
      const raw = parseJson(current) as {
        deleted?: boolean;
        sessionGeneration?: number;
      } | null;
      const floor = raw?.deleted ? stampOf(current) : (raw?.sessionGeneration ?? 0);
      if (floor > generation) return Infinity;
      const currentIdentity = storedSessionIdentity(parseJson(current));
      if (currentIdentity?.sessionId === session.sessionId && currentIdentity.quizId !== quizId) {
        return Infinity;
      }
      return stampOf(current);
    },
    { kind: "session", generation, sessionId: session.sessionId, quizId },
  );
  if (!wrote && (await storage.readText(DATA_LAYOUT.session)) !== text) return false;
  // The checkpoint is committed (this write or an identical retry of it). A snapshot GC in
  // another tab may have collected the snapshot in between; repair without reparsing it, and
  // let a failed repair throw so the same-stamp retry recognizes the committed checkpoint.
  if ((await storage.readText(snapshotPath)) !== snapshotText) {
    await storage.writeTextAtomic(snapshotPath, snapshotText);
  }
  return true;
}

interface QueueHooks {
  onError?: (error: unknown) => void;
  onSaved?: () => void;
  onSuperseded?: () => void;
}

/** Ordered, coalescing, stamped settings saves (the journal only when a data scope is given). */
export function settingsQueue(
  storage: StorageAdapter,
  scope: string | undefined,
  hooks: QueueHooks = {},
): SaveQueue<Settings> {
  return createSaveQueue<Settings>({
    write: (value, stamp) =>
      writeIfNewer(storage, DATA_LAYOUT.settings, stamped(serializeSettings(value), stamp), stamp),
    ...(scope ? { journal: settingsJournal(scope) } : {}),
    ...hooks,
  });
}

/** `null` writes a tombstone, in order with the saves around it. */
export function sessionQueue(
  storage: StorageAdapter,
  hooks: QueueHooks = {},
  scope?: string,
): SaveQueue<GameSession | null> {
  return createSaveQueue<GameSession | null>({
    write: (value, stamp) =>
      value ? saveSession(storage, value, stamp) : clearSession(storage, stamp),
    ...(scope ? { journal: sessionJournal(scope) } : {}),
    ...hooks,
  });
}

export async function clearSession(storage: StorageAdapter, stamp?: number): Promise<boolean> {
  // A stamp from the queue can lag the file after an out-of-queue rename/promotion write.
  const stored = stampOf(await storage.readText(DATA_LAYOUT.session));
  const next = Math.max(stamp ?? Date.now(), stored + 1);
  return writeIfNewer(
    storage,
    DATA_LAYOUT.session,
    JSON.stringify({ savedAt: next, deleted: true }),
    next,
  );
}

/** Library rename: retarget the session's quiz id in either envelope, exact-text CAS. */
export async function redirectSavedSessionQuiz(
  storage: StorageAdapter,
  from: string,
  to: string,
): Promise<void> {
  const text = await storage.readText(DATA_LAYOUT.session);
  if (text === null) return;
  const raw = JSON.parse(text) as unknown;
  if (!isRecord(raw) || raw.deleted === true) return;
  if ("checkpoint" in raw && isRecord(raw.checkpoint)) {
    if (raw.checkpoint.quizId !== from) return;
    raw.checkpoint.quizId = to;
  } else {
    if (raw.quizId !== from) return;
    raw.quizId = to;
  }
  // Only redirect the exact snapshot read above: a concurrent delete/new game wins.
  const stamp = Math.max(Date.now(), stampOf(text) + 1);
  await writeIfNewer(
    storage,
    DATA_LAYOUT.session,
    JSON.stringify({ ...raw, savedAt: stamp }),
    stamp,
    (current) => (current === text ? 0 : Infinity),
    { kind: "exact", expected: text },
  );
}
