import { hasVideo } from "../../core/rich-text";
import { blockedOnline } from "../../services/text-only";
import type { AuthSession } from "./session";
import { roomQuiz } from "../../core/appearance";
import { distributionHeld, parseQuiz, serializeQuiz } from "../../core/quiz";
import { apiBase } from "./config";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** `MEDIA_MISSING`: the library names the server could not find (bounded, validated strings). */
  readonly missing: string[];
  constructor(status: number, code: string, missing: string[] = []) {
    super(code);
    this.status = status;
    this.code = code;
    this.missing = missing;
  }
}

async function call<T>(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const payload = init.body === undefined ? null : JSON.stringify(init.body);
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        // Every non-GET carries the CSRF header (it also forces a CORS preflight cross-site).
        ...((init.method ?? (init.body === undefined ? "GET" : "POST")) === "GET"
          ? {}
          : { "x-mq-csrf": "1" }),
        ...init.headers,
      },
      body: payload,
      cache: "no-store",
      // A stuck request must never trap the user in a locked dialog.
      // 30 s, plus 1 s per 32 KiB of body for a slow uplink.
      signal: AbortSignal.timeout(30_000 + (payload?.length ?? 0) / 32),
    });
  } catch {
    throw new ApiError(0, "NETWORK");
  }
  const text = await response.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok && response.status !== 202) {
    const code = (body as { error?: unknown }).error;
    const missing = (body as { missing?: unknown }).missing;
    throw new ApiError(
      response.status,
      typeof code === "string" ? code : "UNKNOWN",
      Array.isArray(missing)
        ? missing.filter((n): n is string => typeof n === "string").slice(0, 64)
        : [],
    );
  }
  return { status: response.status, body: body as T };
}

export interface DeviceCreds {
  roomId: string;
  deviceId: string;
  token: string;
}

/** A game already in progress, carried into a new room (see `seedSchema` in rooms/protocol.ts). */
export interface RoomSeed {
  scores: number[];
  answered: string[];
  /** Stable id of the team whose turn it is. */
  currentTeamId?: string;
  /** Legacy positional turn, kept only for older callers/tests. */
  currentTeamIndex?: number;
  teamIds?: string[];
  colorIndexes?: number[];
  archived?: boolean[];
  answerHistory?: {
    themeIndex: number;
    questionIndex: number;
    teamId: string;
    awarded: number;
  }[];
  open: { themeIndex: number; questionIndex: number } | null;
  reveal: boolean;
  pickedOption: number | null;
  pickedOptions?: number[];
}

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

/** A fresh create attempt: the caller keeps it until success or a definitive refusal (see `createRoom`). */
export const newCreateAttempt = (): { key: string; token: string } => ({
  key: b64url(crypto.getRandomValues(new Uint8Array(16))).slice(0, 22),
  token: b64url(crypto.getRandomValues(new Uint8Array(32))).slice(0, 43),
});

/** A refusal that a retry cannot fix: the attempt is spent. Network errors, 5xx, 408 and 429 are retried. */
export const definitiveRefusal = (error: unknown): boolean =>
  error instanceof ApiError &&
  // MEDIA_MISSING (409) is a step, not a refusal: upload, then retry the SAME create.
  error.code !== "MEDIA_MISSING" &&
  error.status >= 400 &&
  error.status < 500 &&
  // 401 (expired session / fresh sign-in needed) says nothing about an EARLIER create that may have succeeded.
  error.status !== 401 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * Create contract: the owner device token is generated HERE (like a pairing claim) and `createKey`
 * makes a retry safe: the same key and token return the same room. Pass `retry` to resend an
 * earlier attempt whose answer was lost.
 */
export async function createRoom(
  auth: AuthSession,
  quiz: unknown,
  teams: string[],
  seed?: RoomSeed,
  retry: { key: string; token: string } = newCreateAttempt(),
  keepLook = true,
): Promise<DeviceCreds> {
  // A room never gets background media. Deterministic, so a retry sends the same body.
  const sent =
    typeof quiz === "object" && quiz !== null && "appearance" in quiz
      ? serializeQuiz(roomQuiz(parseQuiz(quiz), keepLook))
      : quiz;
  // Held until the compatibility guard is deployed (Addendum 8): a definitive local refusal, no request.
  const doc = sent as Parameters<typeof distributionHeld>[0];
  if (blockedOnline(doc)) throw new ApiError(422, hasVideo(doc) ? "VIDEO" : "TEXT_ONLY");
  if (Array.isArray(doc.themes) && distributionHeld(doc)) {
    throw new ApiError(422, "QUIZ_INVALID");
  }
  return (
    await call<DeviceCreds>("/api/rooms", {
      headers: { ...auth.headers(), "x-device-token": retry.token },
      body: { quiz: sent, teams, createKey: retry.key, ...(seed ? { seed } : {}) },
    })
  ).body;
}

/**
 * The account that owns a room adds this device as another operator: no code, nothing revoked.
 * (Recovery, which revokes the owner's other devices, is `recoverOwner`.)
 */
export async function joinOwnRoom(
  auth: AuthSession,
  roomId: string,
  mode: "board" | "arena" = "board",
): Promise<DeviceCreds> {
  return (
    await call<DeviceCreds>(
      `/api/rooms/${encodeURIComponent(roomId)}/operators/self${mode === "arena" ? "?mode=arena" : ""}`,
      {
        headers: auth.headers(),
        body: {},
      },
    )
  ).body;
}

export async function ownedRooms(
  auth: AuthSession,
  mode: "board" | "arena" = "board",
): Promise<string[]> {
  return (
    await call<{ rooms: string[] }>(
      mode === "arena" ? "/api/rooms/mine?mode=arena" : "/api/rooms/mine",
      { headers: auth.headers() },
    )
  ).body.rooms;
}

export async function recoverOwner(
  auth: AuthSession,
  roomId: string,
  mode: "board" | "arena" = "board",
): Promise<DeviceCreds> {
  return (
    await call<DeviceCreds>(
      `/api/rooms/${encodeURIComponent(roomId)}/devices${mode === "arena" ? "?mode=arena" : ""}`,
      {
        headers: auth.headers(true),
        body: { confirmDisconnectOthers: true },
      },
    )
  ).body;
}

export interface DisplayJoin extends DeviceCreds {
  title: string;
  hostLabel: string;
}

/** Flow B: redeem a viewer code. No account. */
export async function joinWithCode(code: string): Promise<DisplayJoin> {
  return (await call<DisplayJoin>("/api/join", { body: { code } })).body;
}

/** Flow A, display side: only the hash of the display's own token leaves the device. */
export async function createPairing(
  tokenHash: string,
): Promise<{ code: string; secret: string; expiresAt: number }> {
  return (
    await call<{ code: string; secret: string; expiresAt: number }>("/api/pairings", {
      body: { tokenHash },
    })
  ).body;
}

export async function pollPairing(
  code: string,
  secret: string,
): Promise<Omit<DisplayJoin, "token"> | null> {
  const { status, body } = await call<Omit<DisplayJoin, "token">>(
    `/api/pairings/${encodeURIComponent(code)}`,
    {
      headers: { "x-pairing-secret": secret },
    },
  );
  return status === 202 ? null : body;
}

/** Flow A, phone side: an owner/operator attaches the display that shows `code`. */
export async function claimPairing(
  auth: AuthSession,
  code: string,
  creds: DeviceCreds,
): Promise<void> {
  await call("/api/pairings/claim", {
    headers: { ...auth.headers(), "x-device-token": creds.token },
    body: { code, roomId: creds.roomId },
  });
}

/** A second phone becomes a co-host with a privileged code from the owner. Needs an account. */
export async function joinPrivileged(auth: AuthSession, code: string): Promise<DeviceCreds> {
  return (
    await call<DeviceCreds>("/api/join/privileged", { headers: auth.headers(), body: { code } })
  ).body;
}
