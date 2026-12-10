import { t } from "../../i18n";
import { ApiError, type DeviceCreds } from "./api";

/** The room this browser belongs to (a device credential, never an account token). */
const STORE_KEY = "meowquiz:room";

export interface Stored extends DeviceCreds {
  createdAt: number;
}

export function readStored(): Stored | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    return typeof r["roomId"] === "string" &&
      typeof r["deviceId"] === "string" &&
      typeof r["token"] === "string" &&
      typeof r["createdAt"] === "number"
      ? (r as unknown as Stored)
      : null;
  } catch {
    return null;
  }
}

export function writeStored(value: Stored | null): void {
  try {
    if (value) localStorage.setItem(STORE_KEY, JSON.stringify(value));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // storage blocked: the room still works until this tab closes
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
