import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { createSaveQueue, type Journal, type SaveQueue } from "./save-queue";
import { GameSession } from "../core/session";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  serializeSettings,
  type Settings,
} from "../core/settings";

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

/** `savedAt`: the save-queue stamp inside settings.json / session.json (see save-queue.ts). */
export function stampOf(text: string | null): number {
  const raw = parseJson(text);
  const stamp =
    typeof raw === "object" && raw !== null ? (raw as { savedAt?: unknown }).savedAt : 0;
  return typeof stamp === "number" && Number.isFinite(stamp) ? stamp : 0;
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
): Promise<boolean> {
  if (storage.writeTextIfNewer) return storage.writeTextIfNewer(path, text, stamp, readStamp);
  if (readStamp(await storage.readText(path)) >= stamp) return false;
  await storage.writeTextAtomic(path, text);
  return true;
}

export const stamped = (json: string, stamp: number): string =>
  stamp > 0 ? JSON.stringify({ ...(parseJson(json) as object), savedAt: stamp }) : json;

/**
 * Synchronous copy of the newest unsaved settings. A reload can kill an in-flight IndexedDB
 * transaction; localStorage survives it. Keyed by data scope so an account's pending value never
 * replays into another root. Small payload only: the session (a whole quiz) is queued, not journaled.
 */
const journalKey = (scope: string): string => `meowquiz:journal:${scope}`;

export function settingsJournal(scope: string): Journal<Settings> {
  return {
    put: (stamp, value) =>
      localStorage.setItem(
        journalKey(scope),
        JSON.stringify({ stamp, text: serializeSettings(value) }),
      ),
    clear: (stamp) => {
      try {
        const held = parseJson(localStorage.getItem(journalKey(scope))) as {
          stamp?: number;
        } | null;
        if ((held?.stamp ?? 0) <= stamp) localStorage.removeItem(journalKey(scope));
      } catch {
        // storage blocked: nothing was journaled either
      }
    },
  };
}

/** A restore replaces settings.json: a journal entry from before it must never replay over it. */
export function dropJournal(scope: string): void {
  try {
    localStorage.removeItem(journalKey(scope));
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

export async function loadWorkspace(storage: StorageAdapter, scope?: string): Promise<Workspace> {
  let settingsText = await storage.readText(DATA_LAYOUT.settings);
  const held = scope ? readJournal(scope) : null;
  if (scope && held) {
    // The previous page died before its write committed: finish it (newer stamp wins), else drop it.
    await writeIfNewer(storage, DATA_LAYOUT.settings, stamped(held.text, held.stamp), held.stamp);
    settingsText = await storage.readText(DATA_LAYOUT.settings);
    settingsJournal(scope).clear(held.stamp);
  }
  const settings = normalizeSettings(parseJson(settingsText) ?? DEFAULT_SETTINGS);
  const sessionText = await storage.readText(DATA_LAYOUT.session);
  const raw = parseJson(sessionText) as { deleted?: boolean; sessionGeneration?: number } | null;
  const session = raw?.deleted ? null : GameSession.fromState(raw);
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

/** Session generation prevents a stale tab's *later* edits from reviving a deleted/replaced game. */
function serializeSession(session: GameSession, stamp: number): string {
  let generation = generations.get(session) ?? stamp;
  // Finishing is irreversible for other copies, but this tab may still undo its final answer.
  if (session.isFinished() && !finishedGenerations.has(session)) {
    generation += 1;
    finishedGenerations.add(session);
  }
  generations.set(session, generation);
  return JSON.stringify({ ...session.toState(), sessionGeneration: generation, savedAt: stamp });
}

export async function saveSession(
  storage: StorageAdapter,
  session: GameSession,
  stamp = Date.now(),
): Promise<boolean> {
  const text = serializeSession(session, stamp);
  const generation = generations.get(session) ?? stamp;
  return writeIfNewer(storage, DATA_LAYOUT.session, text, stamp, (stored) => {
    const raw = parseJson(stored) as {
      deleted?: boolean;
      sessionGeneration?: number;
    } | null;
    const floor = raw?.deleted ? stampOf(stored) : (raw?.sessionGeneration ?? 0);
    return floor > generation ? Infinity : stampOf(stored);
  });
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
): SaveQueue<GameSession | null> {
  return createSaveQueue<GameSession | null>({
    write: (value, stamp) =>
      value ? saveSession(storage, value, stamp) : clearSession(storage, stamp),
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
