import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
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
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function loadWorkspace(storage: StorageAdapter): Promise<Workspace> {
  const settings = normalizeSettings(
    parseJson(await storage.readText(DATA_LAYOUT.settings)) ?? DEFAULT_SETTINGS,
  );
  const raw = parseJson(await storage.readText(DATA_LAYOUT.session));
  const session = GameSession.fromState(raw);
  return { settings, session };
}

export async function saveSettings(storage: StorageAdapter, settings: Settings): Promise<void> {
  await storage.writeTextAtomic(DATA_LAYOUT.settings, serializeSettings(settings));
}

export async function saveSession(storage: StorageAdapter, session: GameSession): Promise<void> {
  await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(session.toState()));
}

export async function clearSession(storage: StorageAdapter): Promise<void> {
  await storage.remove(DATA_LAYOUT.session);
}
