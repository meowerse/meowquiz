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
    if (held.stamp > stampOf(settingsText)) {
      settingsText = stamped(held.text, held.stamp);
      await storage.writeTextAtomic(DATA_LAYOUT.settings, settingsText);
    }
    dropJournal(scope);
  }
  const settings = normalizeSettings(parseJson(settingsText) ?? DEFAULT_SETTINGS);
  const sessionText = await storage.readText(DATA_LAYOUT.session);
  const session = GameSession.fromState(parseJson(sessionText));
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

export async function saveSession(
  storage: StorageAdapter,
  session: GameSession,
  stamp = 0,
): Promise<void> {
  await storage.writeTextAtomic(
    DATA_LAYOUT.session,
    stamped(JSON.stringify(session.toState()), stamp),
  );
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
    readStamp: async () => stampOf(await storage.readText(DATA_LAYOUT.settings)),
    write: (value, stamp) => saveSettings(storage, value, stamp),
    ...(scope ? { journal: settingsJournal(scope) } : {}),
    ...hooks,
  });
}

/** `null` removes session.json, in order with the saves around it. */
export function sessionQueue(
  storage: StorageAdapter,
  hooks: QueueHooks = {},
): SaveQueue<GameSession | null> {
  return createSaveQueue<GameSession | null>({
    readStamp: async () => stampOf(await storage.readText(DATA_LAYOUT.session)),
    write: (value, stamp) => (value ? saveSession(storage, value, stamp) : clearSession(storage)),
    ...hooks,
  });
}

export async function clearSession(storage: StorageAdapter): Promise<void> {
  await storage.remove(DATA_LAYOUT.session);
}
