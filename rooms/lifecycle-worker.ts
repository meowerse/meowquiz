import type { Env, Stub } from "./env";
import type { LifecycleKind } from "./lifecycle";
import { metric } from "./metrics";
import type { AuthMode, Principal } from "./verifier";

/**
 * Worker-side account removal (O3). The durable job lives in the Registry (`lifecycle*`); this
 * walks the account's rooms, one `/erase` per room, and settles the job. Every step is idempotent
 * and a failed room only delays that account (`failed` > 0, retried by `sweep`).
 */
export interface LifecycleCounts {
  rooms: number;
  closed: number;
  failed: number;
}

async function reg<T>(env: Env, m: string, ...a: unknown[]): Promise<T> {
  const stub: Stub = env.REGISTRY.get(env.REGISTRY.idFromName("registry-v1") as never);
  const response = await stub.fetch("https://registry.internal/rpc", {
    method: "POST",
    body: JSON.stringify({ m, a }),
  });
  return (await response.json()) as T;
}

/** Closes and deletes every room of `sub`, then settles its job. Safe to run concurrently or twice. */
export async function processAccount(env: Env, sub: string): Promise<LifecycleCounts> {
  const rooms = await reg<string[]>(env, "lifecycleRooms", sub);
  let closed = 0;
  let failed = 0;
  for (const id of rooms) {
    try {
      const stub: Stub = env.ROOM.get(env.ROOM.idFromString(id) as never);
      const response = await stub.fetch("https://room.internal/erase", { method: "POST" });
      const body = (await response.json()) as { ok?: boolean };
      if (response.ok && body.ok === true) closed += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  if (failed > 0) metric("lifecycle_room_failed", { failed });
  await reg(env, "lifecycleSettle", sub, failed === 0, rooms);
  return { rooms: rooms.length, closed, failed };
}

export interface AccountRemoval {
  sub: string;
  kind: LifecycleKind;
  /** `revoke` only: ms epoch; sessions created at or before it are void. */
  revokedBefore?: number;
}

/**
 * Service-binding RPC (`accountRemoved`): record the job durably FIRST, then sweep now. The caller
 * (library lifecycle receiver) must treat `failed > 0` as "retry"; the rooms cron also retries.
 */
export async function accountRemoved(env: Env, input: AccountRemoval): Promise<LifecycleCounts> {
  const { sub, kind } = input;
  const before = input.revokedBefore ?? 0;
  if (typeof sub !== "string" || sub === "" || sub.length > 256) throw new Error("bad sub");
  if (kind !== "erase" && kind !== "revoke") throw new Error("bad kind");
  if (!Number.isSafeInteger(before) || before < 0) throw new Error("bad revokedBefore");
  await reg(env, "lifecycleEnqueue", sub, kind, kind === "erase" ? 0 : before);
  return processAccount(env, sub);
}

/** Cron: retry every open job whose backoff has passed. */
export async function sweep(env: Env, limit = 20): Promise<LifecycleCounts> {
  const total = { rooms: 0, closed: 0, failed: 0 };
  for (const sub of await reg<string[]>(env, "lifecycleDue", limit)) {
    const c = await processAccount(env, sub);
    total.rooms += c.rooms;
    total.closed += c.closed;
    total.failed += c.failed;
  }
  return total;
}

/**
 * R11 at the identity seam: a principal of an erased account, or of a session created at or before
 * `revoked_before`, is no principal. (A Registry failure throws: fail closed, never allow.)
 */
export function guarded(
  env: Env,
  auth: Extract<AuthMode, { ok: true }>,
): Extract<AuthMode, { ok: true }> {
  const allow = async (p: Principal | null): Promise<Principal | null> =>
    p && (await reg<unknown>(env, "lifecycleDenied", p.sub, p.createdAt)) === true ? null : p;
  return {
    ok: true,
    principal: async (request, opts) => allow(await auth.principal(request, opts)),
    fresh: async (request) => allow(await auth.fresh(request)),
  };
}
