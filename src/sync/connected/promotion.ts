import type { Quiz } from "../../contracts/quiz";
import { DATA_LAYOUT, type StorageAdapter } from "../../contracts/storage";
import { serializeQuiz } from "../../core/quiz";
import { GameSession } from "../../core/session";
import { sha256Hex } from "../../services/media";
import { readSavedSession } from "../../services/persistence";
import {
  ApiError,
  definitiveRefusal,
  newCreateAttempt,
  type DeviceCreds,
  type RoomSeed,
} from "./api";
import { RemoteSession } from "./remote-session";
import { t } from "../../i18n";
import { wsUrl } from "./config";

/**
 * "Continue online": a running local game becomes a room through an explicit, idempotent
 * transition (design 5.2). `promotion.json` lives in the active space root, outside the backup
 * allowlist. The local save (`session.json`) is NEVER deleted here: it is the recovery checkpoint,
 * and `transferred` is what stops it from being offered as a second authoritative copy.
 */
export const PROMOTION_FILE = "promotion.json";

export interface Promotion {
  v: 1;
  /** Client-random create key and owner token: kept until success or a definitive refusal. */
  key: string;
  ownerToken: string;
  sessionHash: string;
  state: "pending" | "transferred";
  roomId?: string;
  at: number;
}

export async function readPromotion(storage: StorageAdapter): Promise<Promotion | null> {
  try {
    const raw: unknown = JSON.parse((await storage.readText(PROMOTION_FILE)) ?? "null");
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    return r["v"] === 1 &&
      typeof r["key"] === "string" &&
      typeof r["ownerToken"] === "string" &&
      typeof r["sessionHash"] === "string" &&
      (r["state"] === "pending" || r["state"] === "transferred") &&
      typeof r["at"] === "number"
      ? (r as unknown as Promotion)
      : null;
  } catch {
    return null; // a corrupt record is "none": the local save is untouched
  }
}

const writePromotion = (storage: StorageAdapter, p: Promotion): Promise<void> =>
  storage.writeTextAtomic(PROMOTION_FILE, JSON.stringify(p));

export const clearPromotion = (storage: StorageAdapter): Promise<void> =>
  storage.remove(PROMOTION_FILE);

/** What a running local game carries into a new room (timers and undo stay behind on purpose). */
export function seedOf(game: GameSession): RoomSeed {
  return {
    scores: game.teams.map((team) => team.score),
    answered: [...game.answered],
    currentTeamId: game.currentTeamId,
    teamIds: game.teams.map((team) => team.id),
    colorIndexes: game.teams.map((team) => team.colorIndex),
    archived: game.teams.map((team) => team.archived === true),
    answerHistory: game.answerHistory.map((record) => ({ ...record })),
    open: game.open ? { ...game.open } : null,
    reveal: game.reveal,
    pickedOption: game.pickedOption,
    pickedOptions: [...game.pickedOptions],
  };
}

/**
 * Hash of the game as a reload would see it, without the write time: a save/load round trip
 * normalises some fields (timers are not restored), so hash the normalised form on both sides.
 */
async function stateHash(game: GameSession): Promise<string> {
  const reloaded = GameSession.fromState(game.toState(0)) ?? game;
  return sha256Hex(new TextEncoder().encode(JSON.stringify(reloaded.toState(0))));
}

async function loadSaved(storage: StorageAdapter): Promise<GameSession | null> {
  try {
    return await readSavedSession(storage);
  } catch {
    return null;
  }
}

export interface PromotionDeps {
  storage: StorageAdapter;
  create(body: {
    quiz: unknown;
    teams: string[];
    seed: RoomSeed;
    key: string;
    token: string;
  }): Promise<DeviceCreds>;
  /** Writes the device credential (`meowquiz:room`) so /remote opens the room. */
  saveCreds(creds: DeviceCreds): void;
  /** Closes a room with the owner token; false when unreachable. */
  closeRoom(creds: DeviceCreds): Promise<boolean>;
  /** On 409 MEDIA_MISSING: upload the missing names, true to retry with the SAME key. */
  uploadMissing?(missing: string[], quiz: Quiz): Promise<boolean>;
}

/**
 * Step 1 (user confirmed): stop the timer, save the game, record `pending`. Idempotent: a second
 * click or a replay after a crash returns the pending record of the same game, never a second key.
 */
export async function beginPromotion(
  storage: StorageAdapter,
  game: GameSession,
  now = Date.now(),
): Promise<Promotion> {
  const existing = await readPromotion(storage);
  // Replay (double click, crash) only for a pending record of THIS game: never reuse an old key or a
  // stale `transferred` for a different game.
  if (existing?.state === "pending" && existing.sessionHash === (await stateHash(game))) {
    return existing;
  }
  game.pauseTimer(now); // the running timer stops here and is not seeded (design: timer idle in the room)
  const { saveSession, stampOf } = await import("../../services/persistence");
  const stamp = Math.max(now, stampOf(await storage.readText(DATA_LAYOUT.session)) + 1);
  if (!(await saveSession(storage, game, stamp))) throw new Error(t("op.changedElsewhere"));
  const attempt = newCreateAttempt();
  const record: Promotion = {
    v: 1,
    key: attempt.key,
    ownerToken: attempt.token,
    sessionHash: await stateHash(game),
    state: "pending",
    at: now,
  };
  await writePromotion(storage, record);
  return record;
}

export type PromoteResult =
  | { kind: "transferred"; creds: DeviceCreds }
  | { kind: "pending"; error: unknown }
  | { kind: "refused"; error: unknown }
  | { kind: "changed" };

const inflight = new WeakMap<StorageAdapter, Promise<PromoteResult>>();

/**
 * Step 2: send the create with the recorded key and token. Safe to call again at any time
 * (retry, app start, crash replay): the same key returns the same room.
 */
export function runPromotion(deps: PromotionDeps): Promise<PromoteResult> {
  const running = inflight.get(deps.storage);
  if (running) return running; // double click
  const task = promote(deps).finally(() => inflight.delete(deps.storage));
  inflight.set(deps.storage, task);
  return task;
}

async function promote(deps: PromotionDeps): Promise<PromoteResult> {
  const { storage } = deps;
  const record = await readPromotion(storage);
  if (!record) return { kind: "changed" };
  const game = await loadSaved(storage);
  if (record.state === "pending" && (!game || (await stateHash(game)) !== record.sessionHash)) {
    await clearPromotion(storage); // the save changed under us (a restore): ask again
    return { kind: "changed" };
  }
  if (!game) return { kind: "changed" };
  const body = {
    quiz: serializeQuiz(game.quiz),
    teams: game.teams.map((team) => team.name),
    seed: seedOf(game),
    key: record.key,
    token: record.ownerToken,
  };
  let uploaded = false;
  for (;;) {
    try {
      const creds = await deps.create(body);
      // Order matters: creds first, then `transferred`. A crash between them replays the same key.
      deps.saveCreds(creds);
      await writePromotion(storage, {
        ...record,
        state: "transferred",
        roomId: creds.roomId,
      });
      return { kind: "transferred", creds };
    } catch (error) {
      // MEDIA_MISSING: upload once, retry the SAME key. A failed upload leaves the record `pending`
      // (same key and token); the server expires an abandoned pending claim after minutes.
      if (
        error instanceof ApiError &&
        error.code === "MEDIA_MISSING" &&
        deps.uploadMissing &&
        !uploaded &&
        (uploaded = true) &&
        (await deps.uploadMissing(error.missing, game.quiz).catch(() => false))
      ) {
        continue;
      }
      if (definitiveRefusal(error)) {
        await clearPromotion(storage); // editable again; the caller shows the reason
        return { kind: "refused", error };
      }
      return { kind: "pending", error };
    }
  }
}

/**
 * Cancel while pending: one last retry to learn the outcome. A room that exists is closed with
 * the owner token; unreachable means none (the orphan idles out, closable from the list).
 * Returns whether the orphan could not be confirmed closed.
 */
export async function cancelPromotion(deps: PromotionDeps): Promise<{ orphan: boolean }> {
  // An in-flight run must finish first, or it could write `transferred` after the cancel cleared it.
  await inflight.get(deps.storage)?.catch(() => undefined);
  const record = await readPromotion(deps.storage);
  if (!record || record.state !== "pending") return { orphan: false };
  let orphan = false;
  const game = await loadSaved(deps.storage);
  if (game) {
    try {
      const creds = await deps.create({
        quiz: serializeQuiz(game.quiz),
        teams: game.teams.map((team) => team.name),
        seed: seedOf(game),
        key: record.key,
        token: record.ownerToken,
      });
      orphan = !(await deps.closeRoom(creds).catch(() => false));
    } catch (error) {
      // A definitive refusal (or MEDIA_MISSING, answered before any room exists) made no room;
      // anything else may have hidden a created room.
      orphan = !(
        definitiveRefusal(error) ||
        (error instanceof ApiError && error.code === "MEDIA_MISSING")
      );
    }
  }
  await clearPromotion(deps.storage);
  return { orphan };
}

/** "Continue locally from this save": forks. The room goes on independently; nothing merges back. */
export async function forkLocally(storage: StorageAdapter): Promise<void> {
  const record = await readPromotion(storage);
  if (record?.state === "transferred") await clearPromotion(storage);
}

/** Production close: connect as the owner, send `close`, resolve once the room says it is closed. */
export function closeRoomWithToken(creds: DeviceCreds, timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    const session = new RemoteSession(creds.token, { url: wsUrl(creds.roomId) });
    let sent = false;
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      off();
      session.stop();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const off = session.subscribe(() => {
      const snap = session.get();
      if (snap.ended === "closed") finish(true);
      else if (snap.ended) finish(false);
      else if (!sent && snap.link === "live") sent = session.admin({ type: "close" });
    });
    session.start();
  });
}
