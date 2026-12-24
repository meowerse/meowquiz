import { t } from "../../i18n";
import { ApiError, type DeviceCreds } from "./api";

/**
 * Device credentials, one record PER ROOM (`meowquiz:room:<roomId>`): an account may hold two rooms
 * and opening a second game must never overwrite the first. `sub` is the account that created the
 * record; another account never sees it, and nobody signed out sees it (records from before this field have none and stay visible).
 */
const PREFIX = "meowquiz:room:";
/** The pre-scoping single key. */
const LEGACY_KEY = "meowquiz:room";

export interface Stored extends DeviceCreds {
  createdAt: number;
  sub?: string;
}

function parse(text: string | null): Stored | null {
  try {
    const raw: unknown = JSON.parse(text ?? "null");
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    return typeof r["roomId"] === "string" &&
      typeof r["deviceId"] === "string" &&
      typeof r["token"] === "string" &&
      typeof r["createdAt"] === "number" &&
      (r["sub"] === undefined || typeof r["sub"] === "string")
      ? (r as unknown as Stored)
      : null;
  } catch {
    return null;
  }
}

/** Read once, move, no loss: the old single record becomes a per-room one unless that room already has a newer record. */
function migrateLegacy(): void {
  const old = localStorage.getItem(LEGACY_KEY);
  if (old === null) return;
  const record = parse(old);
  if (!record) return; // unreadable: left in place, never silently deleted
  const key = PREFIX + record.roomId;
  if (localStorage.getItem(key) === null) localStorage.setItem(key, old);
  localStorage.removeItem(LEGACY_KEY);
}

/** Every room credential this browser holds that `sub` may see, newest first: its own and sub-less legacy ones; signed out (no `sub`) only the sub-less legacy ones. */
export function listStored(sub?: string): Stored[] {
  try {
    migrateLegacy();
    const out: Stored[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      const record = key?.startsWith(PREFIX) ? parse(localStorage.getItem(key)) : null;
      if (record && (!record.sub || record.sub === sub)) out.push(record);
    }
    return out.toSorted((x, y) => y.createdAt - x.createdAt);
  } catch {
    return [];
  }
}

/** One room's credential, or the newest one when no room is named. */
export function readStored(roomId?: string, sub?: string): Stored | null {
  const all = listStored(sub);
  return roomId ? (all.find((r) => r.roomId === roomId) ?? null) : (all[0] ?? null);
}

export function writeStored(value: Stored): void {
  try {
    localStorage.setItem(PREFIX + value.roomId, JSON.stringify(value));
  } catch {
    // storage blocked: the room still works until this tab closes
  }
}

export function forgetStored(roomId: string): void {
  try {
    localStorage.removeItem(PREFIX + roomId);
  } catch {
    // storage blocked: nothing stored
  }
}

export function errorText(error: unknown): string {
  if (!(error instanceof ApiError)) return t("connect.err.generic");
  if (error.status === 0) return t("connect.err.network");
  if (error.status === 401 || error.code === "FRESH_AUTH_REQUIRED") return t("connect.err.auth");
  if (error.code === "PREVIEW_ONLY") return t("connect.err.preview");
  if (error.code === "ROOM_LIMIT") return t("connect.err.roomLimit");
  if (error.code === "CONFLICT") return t("connect.err.conflict");
  if (error.code === "ROOMS_PAUSED") return t("connect.err.paused");
  if (error.status === 429) return t("connect.err.rate");
  if (error.code === "ROOM_FULL") return t("connect.err.full");
  if (error.code === "CODE_INVALID") return t("connect.err.code");
  if (error.code === "ROOM_TOO_OLD") return t("connect.err.tooOld");
  if (error.code === "FORBIDDEN") return t("connect.err.forbidden");
  if (error.code === "ROOM_CLOSED") return t("connect.err.gone");
  if (error.code === "TEXT_ONLY") return t("online.textOnly");
  if (error.code === "VIDEO") return t("online.noVideo");
  // QUIZ_HAS_MEDIA is retired by the room-media change; a missing library image still refuses the create.
  if (error.code === "MEDIA_MISSING") {
    return t("connect.err.media");
  }
  if (error.code === "QUIZ_INVALID") {
    return t("connect.err.quiz");
  }
  return t("connect.err.generic");
}

const REMOTE_ERRORS = new Set([
  "STALE_EPOCH",
  "REVISION_CONFLICT",
  "INVALID_TRANSITION",
  "FORBIDDEN",
  "ROOM_FULL",
  "ROOM_CLOSED",
  "RATE_LIMITED",
]);

/** A refused room action, in words. Unknown codes get the generic line (never server text). */
export function remoteError(code: string): string {
  return REMOTE_ERRORS.has(code)
    ? t(`connect.r.err.${code}` as "connect.r.err.STALE_EPOCH")
    : t("connect.r.err.other");
}
