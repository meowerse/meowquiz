import { describe, expect, test } from "bun:test";
import type { CommitArgs, LibraryStore } from "./store-d1";

/**
 * The persistence port contract (spec 2.13): any `LibraryStore` implementation (D1 today, Postgres
 * later) must pass this. `make` returns a fresh, empty store each time.
 */
const commit = (over: Partial<CommitArgs> & { gen: string }): CommitArgs => ({
  sub: "alice",
  uid: `q_${"1".padStart(32, "0")}`,
  baseRev: 0,
  hash: "a".repeat(64),
  doc: "{}",
  refs: [],
  bytes: 2,
  now: 1,
  ...over,
});

export function storeContract(name: string, make: () => LibraryStore): void {
  describe(`store contract: ${name}`, () => {
    test("ensureAccount is idempotent and keeps the first gen", async () => {
      const store = make();
      const first = await store.ensureAccount("alice", "g1", 1);
      const again = await store.ensureAccount("alice", "g2", 2);
      expect(again.gen).toBe(first.gen);
    });

    test("a stale base with different content is a conflict; an identical replay counts once (I1)", async () => {
      const store = make();
      const { gen } = await store.ensureAccount("alice", "g1", 1);
      const created = await store.commit(commit({ gen }), 1);
      expect(created.ok).toBe(true);
      const replay = await store.commit(commit({ gen }), 1);
      expect(replay.ok).toBe(true);
      const stale = await store.commit(commit({ gen, hash: "b".repeat(64) }), 1);
      expect(stale.ok ? "ok" : stale.code).toBe("CONFLICT");
      expect((await store.account("alice"))?.quiz_count).toBe(1);
      expect((await store.revisions("alice", `q_${"1".padStart(32, "0")}`)).length).toBe(1);
    });

    test("a wrong gen is GEN_MISMATCH", async () => {
      const store = make();
      await store.ensureAccount("alice", "g1", 1);
      const r = await store.commit(commit({ gen: "other" }), 1);
      expect(r.ok ? "ok" : r.code).toBe("GEN_MISMATCH");
    });

    test("every read is keyed by sub: another account sees nothing", async () => {
      const store = make();
      const { gen } = await store.ensureAccount("alice", "g1", 1);
      await store.commit(commit({ gen }), 1);
      await store.ensureAccount("bob", "g2", 1);
      expect(await store.head("bob", `q_${"1".padStart(32, "0")}`)).toBeNull();
      expect((await store.changesSince("bob", 0)).heads).toEqual([]);
      expect((await store.liveAfter("bob", "")).heads).toEqual([]);
    });
  });
}
