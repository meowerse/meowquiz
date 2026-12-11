/**
 * Account removal reaches the rooms Worker (owner decision O3). The F2 lifecycle receiver calls
 * `removeAccountRooms` after it has written `erased_subjects` (purge Phase A) or recorded a
 * revocation. Rooms are closed and wiped immediately and durably on the rooms side (its own job
 * table plus cron); this only delivers the order and drops the account's pins (Phase B).
 */
export interface RoomsLifecycle {
  accountRemoved(input: {
    sub: string;
    kind: "erase" | "revoke";
    revokedBefore?: number;
  }): Promise<{ rooms: number; closed: number; failed: number }>;
}

export interface LifecycleDeps {
  /** Service binding `ROOMS` (rooms Worker). Absent until rooms is deployed: delivery then throws. */
  ROOMS?: RoomsLifecycle;
}

/**
 * Throws when anything is left undone so the caller's durable job retries: rooms unbound or
 * unreachable, a room that failed to close, or the pin delete failing. Both steps always run
 * (the pin delete only on an erase).
 * Idempotent: a retry re-closes nothing that is gone and re-deletes no pins.
 */
export async function removeAccountRooms(
  env: LifecycleDeps,
  store: { deletePins(sub: string): Promise<void> },
  input: { sub: string; kind: "erase" | "revoke"; revokedBefore?: number },
): Promise<{ rooms: number; closed: number }> {
  let counts = { rooms: 0, closed: 0 };
  let error: unknown;
  try {
    if (!env.ROOMS) throw new Error("ROOMS binding missing");
    const result = await env.ROOMS.accountRemoved(input);
    counts = { rooms: result.rooms, closed: result.closed };
    if (result.failed > 0) throw new Error(`${result.failed} room(s) not closed`);
  } catch (e) {
    error = e;
  }
  try {
    // A revoke keeps rooms of newer sessions: only an erase may drop every pin of the account.
    if (input.kind === "erase") await store.deletePins(input.sub);
  } catch (e) {
    error ??= e;
  }
  if (error !== undefined) throw error;
  return counts;
}
