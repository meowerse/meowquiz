import {
  ARENA_API,
  ARENA_PROTOCOL,
  type ArenaClientFrame,
  type ArenaServerFrame,
  type ArenaCreated,
  type ArenaJoined,
  type ArenaCreate,
} from "../contracts/arena-transport";
import { ApiError } from "../sync/connected/api";
import type { AuthSession } from "../sync/connected/session";

export type Seat = Pick<ArenaJoined, "roomId" | "token"> & { owner?: boolean; expiresAt?: number };

async function post<T>(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(ARENA_API + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mq-csrf": "1", ...headers },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(45000),
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new ApiError(response.status, data.error ?? "UNKNOWN");
  return data;
}
export async function createArena(
  auth: AuthSession,
  body: ArenaCreate,
  token: string,
): Promise<Seat> {
  const { roomId } = await post<ArenaCreated>("", body, {
    ...auth.headers(),
    "x-device-token": token,
  });
  return { roomId, token, owner: true };
}
export function enterArena(code: string, viewer: boolean) {
  return post<ArenaJoined>(viewer ? "/viewer" : "/join", { code });
}

export function readSeat(key: string): Seat | null {
  try {
    const player = key.startsWith("join:");
    const storage = player ? localStorage : sessionStorage;
    const seat = JSON.parse(storage.getItem("mq:arena:" + key) ?? "null");
    if (player && seat && (!Number.isSafeInteger(seat.expiresAt) || seat.expiresAt <= Date.now())) {
      storage.removeItem("mq:arena:" + key);
      return null;
    }
    if (
      typeof seat?.roomId === "string" &&
      typeof seat.token === "string" &&
      /^[A-Za-z0-9_-]+$/.test(seat.token)
    )
      return seat;
  } catch {
    /* private browsing */
  }
  return null;
}
export function rememberSeat(key: string, seat: Seat | null) {
  try {
    const storage = key.startsWith("join:") ? localStorage : sessionStorage;
    if (seat)
      storage.setItem(
        "mq:arena:" + key,
        JSON.stringify({
          roomId: seat.roomId,
          token: seat.token,
          owner: seat.owner === true,
          expiresAt: seat.expiresAt,
        }),
      );
    else storage.removeItem("mq:arena:" + key);
  } catch {
    /* The current socket can still reconnect in memory. */
  }
}

export class SeatStorageError extends Error {}

// Called under the cross-tab lock. Reserve space before consuming a player slot.
// If publishing a successful admission fails, leave the reservation in place so
// another tab cannot silently obtain a second identity for the same game.
export async function admitPlayer(code: string): Promise<Seat> {
  const key = "join:" + code;
  const storageKey = "mq:arena:" + key;
  const saved = readSeat(key);
  if (saved) return saved;
  if (!/^[2-9A-HJ-NP-Z]{8}$/.test(code)) throw new ApiError(400, "CODE_INVALID");
  try {
    if (localStorage.getItem(storageKey) !== null) throw new SeatStorageError();
    const reservation = JSON.stringify({
      expiresAt: Date.now() + 86400000,
      pending: true,
      padding: " ".repeat(256),
    });
    localStorage.setItem(storageKey, reservation);
    if (localStorage.getItem(storageKey) !== reservation) throw new SeatStorageError();
  } catch {
    throw new SeatStorageError();
  }
  let joined;
  try {
    joined = await enterArena(code, false);
  } catch (error) {
    localStorage.removeItem(storageKey);
    throw error;
  }
  rememberSeat(key, joined);
  const stored = readSeat(key);
  if (stored?.token !== joined.token || stored.roomId !== joined.roomId)
    throw new SeatStorageError();
  return stored;
}

export function arenaLink(
  seat: Seat,
  receive: (frame: ArenaServerFrame) => void,
  disconnected: (code: number) => void,
) {
  let ws: WebSocket | undefined;
  let beat: number | undefined,
    retry: number | undefined,
    attempt = 0;
  function connect() {
    const url =
      location.origin.replace(/^http/, "ws") +
      ARENA_API +
      "/" +
      encodeURIComponent(seat.roomId) +
      "/ws";
    const socket = new WebSocket(url, [ARENA_PROTOCOL, "tok." + seat.token]);
    ws = socket;
    let seen = Date.now();
    beat = window.setInterval(() => {
      if (Date.now() - seen > 50000) socket.close();
      else if (socket.readyState === WebSocket.OPEN) socket.send("hb");
    }, 20000);
    socket.addEventListener("message", (event) => {
      if (ws !== socket) return;
      seen = Date.now();
      attempt = 0;
      if (event.data === "hb") return;
      let frame: ArenaServerFrame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        socket.close();
        return;
      }
      if ("t" in frame && frame.t === "ping") send({ t: "pong", nonce: frame.nonce });
      else receive(frame);
    });
    socket.addEventListener("close", (event) => {
      if (ws !== socket) return;
      clearInterval(beat);
      disconnected(event.code);
      if ([4001, 4002, 4003, 4401, 1002, 1003].includes(event.code)) return;
      retry = window.setTimeout(connect, Math.min(10000, 500 * 2 ** attempt++));
    });
  }
  function send(frame: ArenaClientFrame) {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  }
  connect();
  return {
    send,
    close() {
      clearInterval(beat);
      clearTimeout(retry);
      const old = ws;
      ws = undefined;
      old?.close();
    },
  };
}
