import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Env, Namespace } from "./env";
import { accountRemoved, guarded, sweep } from "./lifecycle-worker";
import { RegistryCore } from "./registry-core";
import { testEnv } from "./test-sql";
import type { Principal } from "./verifier";

/** Real Registry core over bun:sqlite behind the namespace seam; rooms are scripted fakes. */
function rig() {
  const db = new Database(":memory:");
  const clock = { now: 10_000_000 };
  const core = new RegistryCore(testEnv(db, clock));
  const erased: string[] = [];
  const failing = new Set<string>();
  /** Rooms whose Durable Object is already empty: `/erase` is a no-op and never calls the Registry. */
  const ghosts = new Set<string>();
  const call = core as unknown as Record<string, (...a: unknown[]) => unknown>;
  const registry: Namespace = {
    idFromName: () => "reg",
    idFromString: (id) => id,
    newUniqueId: () => ({ toString: () => "x" }),
    get: () => ({
      fetch: async (_u, init) => {
        const { m, a } = JSON.parse(String(init?.body)) as { m: string; a: unknown[] };
        return Response.json(call[m]?.apply(core, a) ?? null);
      },
    }),
  };
  const rooms: Namespace = {
    idFromName: () => "",
    idFromString: (id) => id,
    newUniqueId: () => ({ toString: () => "x" }),
    get: ((id: string) => ({
      fetch: async (url: string) => {
        if (!url.endsWith("/erase")) throw new Error("only /erase");
        if (failing.has(id)) return Response.json({ ok: false });
        erased.push(id);
        if (!ghosts.has(id)) core.closeRoom(id); // what a live Room does through its Registry call
        return Response.json({ ok: true });
      },
    })) as never,
  };
  const env = { ROOM: rooms, REGISTRY: registry } as Env;
  return { core, clock, env, erased, failing, ghosts };
}

describe("account removal job (O3)", () => {
  test("closes every owned room AND a pending create claim, counts them, and marks the job done", async () => {
    const r = rig();
    r.core.addOwner("alice", "r1");
    r.core.addOwner("bob", "r3");
    r.core.claimCreate("alice", "k", "h".repeat(64), "r2"); // claimed, never registered
    const counts = await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    expect(counts).toEqual({ rooms: 2, closed: 2, failed: 0 });
    expect(r.erased.toSorted()).toEqual(["r1", "r2"]);
    expect(r.core.owned("alice")).toEqual([]);
    expect(r.core.owned("bob")).toEqual(["r3"]); // other accounts untouched
    expect(r.core.lifecycleDue(10)).toEqual([]);
  });

  test("registry rows of rooms whose Durable Object is already gone are cleared when the job settles", async () => {
    const r = rig();
    r.ghosts.add("r1").add("r2");
    r.core.addOwner("alice", "r1");
    r.core.claimCreate("alice", "k", "h".repeat(64), "r2");
    expect(await accountRemoved(r.env, { sub: "alice", kind: "erase" })).toEqual({
      rooms: 2,
      closed: 2,
      failed: 0,
    });
    expect(r.core.lifecycleRooms("alice")).toEqual([]);
  });

  test("a replay is idempotent: nothing is erased twice", async () => {
    const r = rig();
    r.core.addOwner("alice", "r1");
    await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    const again = await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    expect(again).toEqual({ rooms: 0, closed: 0, failed: 0 });
    expect(r.erased).toEqual(["r1"]);
  });

  test("a failing room is counted, the job stays open with backoff, and the cron sweep finishes it", async () => {
    const r = rig();
    r.core.addOwner("alice", "r1");
    r.core.addOwner("alice", "r2");
    r.failing.add("r2");
    const first = await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    expect(first).toEqual({ rooms: 2, closed: 1, failed: 1 });
    expect(r.core.owned("alice")).toEqual(["r2"]); // the failed room is still findable
    expect(await sweep(r.env)).toEqual({ rooms: 0, closed: 0, failed: 0 }); // backoff not over
    r.failing.clear();
    r.clock.now += 2 * 60_000;
    expect(await sweep(r.env)).toEqual({ rooms: 1, closed: 1, failed: 0 });
    expect(r.core.lifecycleDue(10)).toEqual([]);
  });

  test("a room created while the sweep ran is caught by addOwner's answer", async () => {
    const r = rig();
    await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    expect(r.core.addOwner("alice", "late")).toBe(true); // the worker sweeps again
    expect(r.core.addOwner("bob", "fine")).toBe(false);
  });

  test("a revoke sweep never erases a room of a newer session, even while the job is open or retried", async () => {
    const r = rig();
    r.core.addOwner("alice", "old"); // registered at 10_000_000, by a session <= revokedBefore
    r.clock.now += 1_000;
    const cut = r.clock.now;
    r.failing.add("old");
    expect(
      await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: cut }),
    ).toEqual({ rooms: 1, closed: 0, failed: 1 });
    r.clock.now += 1_000; // job still open (backoff): a post-revoke session creates a room
    expect(r.core.addOwner("alice", "new")).toBe(false); // no re-sweep order
    r.failing.clear();
    r.clock.now += 2 * 60_000;
    expect(await sweep(r.env)).toEqual({ rooms: 1, closed: 1, failed: 0 });
    expect(r.erased).toEqual(["old"]);
    expect(r.core.owned("alice")).toEqual(["new"]); // the settle did not drop the newer room's route
    expect(r.core.lifecycleDue(10)).toEqual([]);
  });

  test("a room registered while the erase sweep ran keeps its route (the settle drops only the swept ids)", async () => {
    const r = rig();
    r.core.addOwner("alice", "r1");
    const rooms = r.core.lifecycleRooms("alice");
    r.core.lifecycleEnqueue("alice", "erase", 0);
    r.core.addOwner("alice", "late"); // created concurrently, after the room list was taken
    r.core.lifecycleSettle("alice", true, rooms);
    expect(r.core.owned("alice")).toEqual(["late"]);
  });

  test("revokedBefore = 0 erases nothing; a later erase takes everything", async () => {
    const r = rig();
    r.core.addOwner("alice", "r1");
    expect(await accountRemoved(r.env, { sub: "alice", kind: "revoke" })).toEqual({
      rooms: 0,
      closed: 0,
      failed: 0,
    });
    expect(r.erased).toEqual([]);
    expect(r.core.owned("alice")).toEqual(["r1"]);
    await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    expect(r.erased).toEqual(["r1"]);
  });

  test("N1: a revoke sweeps a room an OLD (stolen) session created after revokedBefore, and spares a newer session's room", async () => {
    const r = rig();
    // revokedBefore = 5_000. The stolen session was created at 4_000; the room registers at 10_000_000,
    // long after the cutoff, and before any job exists (the window N1 closes).
    r.core.addOwner("alice", "stolen", 4_000);
    r.core.addOwner("alice", "newer", 6_000); // a genuinely newer session
    const counts = await accountRemoved(r.env, {
      sub: "alice",
      kind: "revoke",
      revokedBefore: 5_000,
    });
    expect(counts).toEqual({ rooms: 1, closed: 1, failed: 0 });
    expect(r.erased).toEqual(["stolen"]);
    expect(r.core.owned("alice")).toEqual(["newer"]);
  });

  test("N1: a pending create claim of an old session is swept, one of a newer session is not", async () => {
    const r = rig();
    r.core.claimCreate("alice", "k1", "h".repeat(64), "pending-old", 4_500);
    r.core.claimCreate("alice", "k2", "h".repeat(64), "pending-new", 6_000);
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 5_000 });
    expect(r.erased).toEqual(["pending-old"]);
  });

  test("N1 race: a stolen session's create reaching addOwner AFTER the sweep settled is told to sweep again", async () => {
    const r = rig();
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 5_000 }); // job done
    expect(r.core.addOwner("alice", "late-stolen", 4_000)).toBe(true); // old session: sweep it now
    expect(r.core.addOwner("alice", "late-newer", 6_000)).toBe(false); // newer session: keep
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 5_000 }); // the worker's re-sweep
    expect(r.erased).toEqual(["late-stolen"]);
    expect(r.core.owned("alice")).toEqual(["late-newer"]);
  });

  test("N1: legacy rows without session_created_at fall back to their registration time", async () => {
    const r = rig();
    r.core.addOwner("alice", "legacy"); // registered at 10_000_000, no session time
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 9_999_999 });
    expect(r.erased).toEqual([]);
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 10_000_000 });
    expect(r.erased).toEqual(["legacy"]);
  });

  test("bad input is refused before anything is recorded", async () => {
    const r = rig();
    for (const bad of [
      { sub: "", kind: "erase" },
      { sub: "a", kind: "nuke" },
      { sub: "a", kind: "revoke", revokedBefore: -1 },
      { sub: "a", kind: "revoke", revokedBefore: 1.5 },
    ] as never[]) {
      await expect(accountRemoved(r.env, bad)).rejects.toThrow();
    }
    expect(r.core.lifecycleDenied("a", 0)).toBe(false);
  });
});

const principal = (createdAt: number): Principal => ({
  sub: "alice",
  sref: "s",
  authTime: 1,
  createdAt,
});

const auth = (r: ReturnType<typeof rig>, createdAt: number) =>
  guarded(r.env, {
    ok: true,
    principal: async () => principal(createdAt),
    fresh: async () => principal(createdAt),
  });

describe("R11: erased and revoked_before at the identity seam", () => {
  const req = new Request("https://x.test/");

  test("revoked_before voids sessions created at or before it; a newer session passes; revoked_before only grows", async () => {
    const r = rig();
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 1000 });
    expect(await auth(r, 1000).principal(req)).toBeNull();
    expect(await auth(r, 1000).fresh(req)).toBeNull();
    expect((await auth(r, 1001).principal(req))?.sub).toBe("alice");
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 500 }); // older: no change
    expect((await auth(r, 1001).principal(req))?.sub).toBe("alice");
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 2000 });
    expect(await auth(r, 1001).principal(req)).toBeNull();
  });

  test("erased is permanent and never downgraded by a later revoke; other accounts are unaffected", async () => {
    const r = rig();
    await accountRemoved(r.env, { sub: "alice", kind: "erase" });
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 1 });
    expect(await auth(r, 9e15).principal(req)).toBeNull();
    r.clock.now += 400 * 86_400_000;
    r.core.prune();
    expect(r.core.lifecycleDenied("alice", 9e15)).toBe(true); // erase tombstone outlives the revoke TTL
    expect(r.core.lifecycleDenied("bob", 0)).toBe(false);
  });

  test("a revoke tombstone is pruned after 90 days; a null principal is passed through; a Registry failure fails closed", async () => {
    const r = rig();
    await accountRemoved(r.env, { sub: "alice", kind: "revoke", revokedBefore: 1000 });
    r.clock.now += 91 * 86_400_000;
    r.core.prune();
    expect(r.core.lifecycleDenied("alice", 0)).toBe(false);
    const none = guarded(r.env, { ok: true, principal: async () => null, fresh: async () => null });
    expect(await none.principal(req)).toBeNull();
    const broken = guarded(
      {
        ...r.env,
        REGISTRY: {
          ...r.env.REGISTRY,
          get: () => {
            throw new Error("down");
          },
        },
      } as Env,
      {
        ok: true,
        principal: async () => principal(5),
        fresh: async () => null,
      },
    );
    await expect(broken.principal(req)).rejects.toThrow();
  });
});
