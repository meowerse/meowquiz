/** Socket helpers that never throw: a dead socket must not abort a fan-out or an expiry. */

export interface SocketLike {
  send(text: string): void;
  close(code: number, reason?: string): void;
}

export function trySend(ws: SocketLike, text: string): boolean {
  try {
    ws.send(text);
    return true;
  } catch {
    return false; // already closed (rejected, kicked, policy): nothing to deliver to
  }
}

export function tryClose(ws: SocketLike, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}

export interface ExpiryDeps {
  /** `RoomCore.markClosed`: refuses every new upgrade, command and redeem. Synchronous. */
  markClosed(): void;
  closedFrame(reason: string): string;
  sockets(): SocketLike[];
  closeRoomInRegistry(): Promise<void>;
  deleteAlarm(): Promise<void>;
  deleteAll(): Promise<void>;
}

/**
 * Expiry (§2.9). Order matters: mark closed BEFORE the first await (the Registry await would
 * otherwise let new upgrades and commands land in a room about to be wiped), notify, delete,
 * and only then close whatever sockets remain. Every socket operation is individually guarded
 * so one dead socket cannot make the alarm reject and retry forever.
 */
export async function expireRoom(deps: ExpiryDeps): Promise<void> {
  deps.markClosed();
  const frame = deps.closedFrame("expired");
  for (const ws of deps.sockets()) trySend(ws, frame);
  await deps.closeRoomInRegistry();
  await deps.deleteAlarm();
  await deps.deleteAll();
  for (const ws of deps.sockets()) tryClose(ws, 4002, "expired");
}

/** Fixed-window frame budget kept in the socket attachment (no row write). */
export interface Budget {
  start: number;
  n: number;
}

export const VIEWER_BUDGET = { frames: 20, windowMs: 10_000 } as const;

/** 20 frames/s per socket: far above a person (the e2e walk sends 150 in a burst), and it bounds the library `check` cost of valid commands. */
export const PRIV_BUDGET = { frames: 200, windowMs: 10_000 } as const;

export function spend(
  prev: Budget | undefined,
  now: number,
  limit: { frames: number; windowMs: number } = VIEWER_BUDGET,
): { budget: Budget; over: boolean } {
  if (!prev || now - prev.start >= limit.windowMs) {
    return { budget: { start: now, n: 1 }, over: false };
  }
  const n = prev.n + 1;
  return { budget: { start: prev.start, n }, over: n > limit.frames };
}

/** True only for the socket's first `resume` frame: the one that changes who is online. */
export function firstResume(attachment: { seen?: true }, message: string): boolean {
  if (attachment.seen) return false;
  try {
    return (JSON.parse(message) as { t?: unknown }).t === "resume";
  } catch {
    return false;
  }
}
