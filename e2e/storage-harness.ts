// Bundled locally by persistence.spec.ts to exercise the real adapters in independent browser tabs.
import { BrowserStorage } from "../src/services/browser-storage";
import { scoped } from "../src/services/scoped-storage";
import {
  loadWorkspace,
  saveSession,
  clearSession,
  stampOf,
  writeIfNewer,
} from "../src/services/persistence";
import { createDemoQuiz } from "../src/core/quiz";
import { GameSession } from "../src/core/session";

const storage = scoped(new BrowserStorage(), "cas-test");
let held: GameSession | null = null;
export const write = (stamp: number, value: string) =>
  writeIfNewer(storage, "settings.json", JSON.stringify({ savedAt: stamp, value }), stamp);
export const read = () => storage.readText("settings.json");
export const begin = () => {
  held = GameSession.create(createDemoQuiz(), ["A", "B"]);
  return saveSession(storage, held, 100);
};
export const load = async () => {
  held = (await loadWorkspace(storage)).session;
};
export const remove = () => clearSession(storage, 200);
export const saveHeld = () => (held ? saveSession(storage, held, 300) : Promise.resolve(false));
export const status = async () => {
  const workspace = await loadWorkspace(storage);
  return {
    game: workspace.session?.sessionId ?? null,
    stamp: stampOf(await storage.readText("session.json")),
  };
};
export const fresh = () =>
  saveSession(storage, GameSession.create(createDemoQuiz(), ["C", "D"]), 400);

const root = new BrowserStorage();
let rootHeld: GameSession | null = null;
export const captureRoot = async () => {
  rootHeld = (await loadWorkspace(root)).session;
};
export const saveRootHeld = () =>
  rootHeld ? saveSession(root, rootHeld, Date.now() + 10000) : Promise.resolve(false);
export const rootDeleted = async () =>
  JSON.parse((await root.readText("session.json")) ?? "null")?.deleted === true;
