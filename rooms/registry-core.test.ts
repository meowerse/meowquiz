import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LIMITS } from "./protocol";
import { MEDIA_WAIT_TTL_MS, RegistryCore } from "./registry-core";
import { bunSql } from "./test-sql";

function registry(): { reg: RegistryCore; clock: { now: number } } {
  const db = new Database(":memory:");
  const clock = { now: 5_000_000 };
  return {
    clock,
    reg: new RegistryCore({
      sql: bunSql(db),
      tx: (fn) => db.transaction(fn)(),
      now: () => clock.now,
    }),
  };
}

const PAYLOAD = { roomId: "room-1", deviceId: "dev-1", title: "Quiz", hostLabel: "" };
const HASH = "a".repeat(64);

describe("codes (scenario 19)", () => {
  test("a code routes only for its own kind, until it expires or is revoked", () => {
    const { reg, clock } = registry();
    expect(reg.register("ABCDEFGH", "viewer", "r1", clock.now + 1000)).toBe(true);
    expect(reg.lookup("ABCDEFGH", "viewer")).toEqual({ roomId: "r1" });
    expect(reg.lookup("ABCDEFGH", "privileged")).toBeNull();
    expect(reg.lookup("ZZZZZZZZ", "viewer")).toBeNull();
    clock.now += 1000;
    expect(reg.lookup("ABCDEFGH", "viewer")).toBeNull();

    reg.register("JKLMNPQR", "privileged", "r1", clock.now + 5000);
    reg.revoke("JKLMNPQR");
    expect(reg.lookup("JKLMNPQR", "privileged")).toBeNull();
  });

  test("closing a room revokes its routes and owner rows", () => {
    const { reg, clock } = registry();
    reg.register("ABCDEFGH", "viewer", "r1", clock.now + 1000);
    reg.register("23456789", "viewer", "r2", clock.now + 1000);
    reg.addOwner("sub", "r1");
    reg.addOwner("sub", "r2");
    reg.closeRoom("r1");
    expect(reg.lookup("ABCDEFGH", "viewer")).toBeNull();
    expect(reg.lookup("23456789", "viewer")).toEqual({ roomId: "r2" });
    expect(reg.owned("sub")).toEqual(["r2"]);
    expect(reg.owned("other")).toEqual([]);
  });

  test("flow A: single-use claim; the payload is delivered on one poll only", () => {
    const { reg } = registry();
    const pairing = reg.createPairing(HASH);
    expect(pairing.code).toHaveLength(6);
    expect(reg.pollPairing(pairing.code, pairing.secret)).toEqual({ status: "pending" });
    expect(reg.pollPairing(pairing.code, "wrong".padEnd(43, "x"))).toBeNull();
    expect(reg.pairingHash(pairing.code)).toBe(HASH);
    expect(reg.claimPairing(pairing.code, PAYLOAD)).toBe(true);
    expect(reg.claimPairing(pairing.code, PAYLOAD)).toBe(false);
    expect(reg.pairingHash(pairing.code)).toBeNull();
    expect(reg.pollPairing(pairing.code, pairing.secret)).toEqual({
      status: "ready",
      payload: PAYLOAD,
    });
    expect(reg.pollPairing(pairing.code, pairing.secret)).toBeNull();
    expect(reg.claimPairing(pairing.code, PAYLOAD)).toBe(false);
  });

  test("an expired pairing cannot be claimed or polled", () => {
    const { reg, clock } = registry();
    const pairing = reg.createPairing(HASH);
    clock.now += LIMITS.pairingTtlMs;
    expect(reg.claimPairing(pairing.code, PAYLOAD)).toBe(false);
    expect(reg.pollPairing(pairing.code, pairing.secret)).toBeNull();
  });
});

describe("rate limits (scenario 23)", () => {
  test("the 11th redeem in a minute is RATE_LIMITED with Retry-After; the window then resets", () => {
    const { reg, clock } = registry();
    for (let i = 0; i < 10; i += 1) expect(reg.redeemGate("203.0.113.9")).toEqual({ ok: true });
    clock.now += 20_000;
    expect(reg.redeemGate("203.0.113.9")).toEqual({ ok: false, retryAfter: 40 });
    expect(reg.redeemGate("203.0.113.10")).toEqual({ ok: true });
    clock.now += 40_000;
    expect(reg.redeemGate("203.0.113.9")).toEqual({ ok: true });
  });

  test("20 failures in 10 minutes block the address even under the per-minute limit", () => {
    const { reg, clock } = registry();
    for (let i = 0; i < 20; i += 1) {
      clock.now += 20_000;
      expect(reg.redeemGate("198.51.100.1").ok).toBe(true);
      reg.redeemFailed("198.51.100.1");
    }
    clock.now += 20_000;
    expect(reg.redeemGate("198.51.100.1").ok).toBe(false);
    clock.now += 600_000;
    expect(reg.redeemGate("198.51.100.1").ok).toBe(true);
  });

  test("room creation is 10 per hour per account; pairing creation 10 per minute per address", () => {
    const { reg } = registry();
    for (let i = 0; i < 10; i += 1) expect(reg.createRoomGate("sub-1").ok).toBe(true);
    expect(reg.createRoomGate("sub-1").ok).toBe(false);
    expect(reg.createRoomGate("sub-2").ok).toBe(true);
    for (let i = 0; i < 10; i += 1) expect(reg.pairingGate("1.1.1.1").ok).toBe(true);
    expect(reg.pairingGate("1.1.1.1").ok).toBe(false);
  });

  test("keys never hold the raw address or account id", () => {
    const db = new Database(":memory:");
    const reg = new RegistryCore({
      sql: bunSql(db),
      tx: (fn) => db.transaction(fn)(),
      now: () => 1,
    });
    reg.redeemGate("203.0.113.9");
    reg.createRoomGate("secret-sub");
    const keys = (db.query("SELECT key FROM hits").all() as { key: string }[])
      .map((r) => r.key)
      .join(" ");
    expect(keys).not.toContain("203.0.113.9");
    expect(keys).not.toContain("secret-sub");
  });
});

describe("housekeeping", () => {
  test("prune drops expired rows and reports whether anything remains", () => {
    const { reg, clock } = registry();
    reg.register("ABCDEFGH", "viewer", "r1", clock.now + 1000);
    reg.hit("k", 5, 1000);
    expect(reg.hasRows()).toBe(true);
    clock.now += 3_600_001;
    expect(reg.prune()).toBe(false);
    expect(reg.hasRows()).toBe(false);
    reg.addOwner("sub", "r1");
    clock.now += LIMITS.hardMs + 3_600_001;
    expect(reg.prune()).toBe(false);
  });
});

describe("owner recovery gate", () => {
  test("5 recoveries per hour per account, others unaffected", () => {
    const { reg, clock } = registry();
    for (let i = 0; i < 5; i += 1) expect(reg.recoveryGate("alice").ok).toBe(true);
    const blocked = reg.recoveryGate("alice");
    expect(blocked.ok).toBe(false);
    expect(reg.recoveryGate("bob").ok).toBe(true);
    clock.now += 3_600_001;
    expect(reg.recoveryGate("alice").ok).toBe(true);
  });
});

describe("same-account operator gate", () => {
  test("20 per hour per account, others unaffected", () => {
    const { reg, clock } = registry();
    for (let i = 0; i < 20; i += 1) expect(reg.selfOperatorGate("alice").ok).toBe(true);
    expect(reg.selfOperatorGate("alice").ok).toBe(false);
    expect(reg.selfOperatorGate("bob").ok).toBe(true);
    clock.now += 3_600_001;
    expect(reg.selfOperatorGate("alice").ok).toBe(true);
  });
});

const claim = (reg: RegistryCore, key: string, room: string) =>
  reg.claimCreate("sub-1", key, HASH, room);

describe("media-waiting create claims", () => {
  test("an abandoned MEDIA_MISSING claim frees its slot after 15 min, long before the 24 h claim TTL", () => {
    const { reg, clock } = registry();
    expect(claim(reg, "k1", "r1").ok).toBe(true);
    expect(claim(reg, "k2", "r2").ok).toBe(true);
    expect(claim(reg, "k3", "r3")).toEqual({ ok: false, code: "ROOM_LIMIT" });
    reg.markMediaWait("sub-1", "k1");
    clock.now += MEDIA_WAIT_TTL_MS - 1;
    expect(claim(reg, "k3", "r3")).toEqual({ ok: false, code: "ROOM_LIMIT" });
    clock.now += 2;
    expect(claim(reg, "k3", "r3").ok).toBe(true); // k1 expired, the 2-room limit is not wedged
    expect(claim(reg, "k2", "r2")).toEqual({ ok: true, roomId: "r2" }); // a plain claim keeps the 24 h TTL
  });

  test("the retry of a waiting key refreshes it and returns the same room (no duplicate)", () => {
    const { reg, clock } = registry();
    claim(reg, "k1", "r1");
    reg.markMediaWait("sub-1", "k1");
    clock.now += MEDIA_WAIT_TTL_MS - 1000;
    expect(claim(reg, "k1", "rX")).toEqual({ ok: true, roomId: "r1" });
    clock.now += MEDIA_WAIT_TTL_MS - 1000; // 30 min since the first claim, 15 min - 1 s since the retry
    expect(claim(reg, "k1", "rY")).toEqual({ ok: true, roomId: "r1" });
  });

  test("registering the owner clears the media wait (the claim is no longer waiting)", () => {
    const { reg } = registry();
    claim(reg, "k1", "r1");
    reg.markMediaWait("sub-1", "k1");
    reg.addOwner("sub-1", "r1");
    const row = (reg as unknown as { rows<T>(q: string, ...a: unknown[]): T[] }).rows<{
      media_wait: number | null;
    }>("SELECT media_wait FROM creates WHERE sub=? AND key=?", "sub-1", "k1");
    expect(row[0]?.media_wait).toBeNull();
  });

  test("a claim whose room is already registered is never expired by the media rule", () => {
    const { reg, clock } = registry();
    claim(reg, "k1", "r1");
    reg.markMediaWait("sub-1", "k1");
    reg.addOwner("sub-1", "r1");
    clock.now += MEDIA_WAIT_TTL_MS * 4;
    reg.prune();
    expect(claim(reg, "k1", "rZ")).toEqual({ ok: true, roomId: "r1" });
  });
});

describe("Arena admission limits", () => {
  test("shared classroom IP, failed lookups and fixed daily breaker survive pruning", () => {
    const { reg, clock } = registry();
    for (let i = 0; i < 60; i++) expect(reg.arenaJoinGate("class").ok).toBe(true);
    expect(reg.arenaJoinGate("class").ok).toBe(false);
    clock.now += 60000;
    expect(reg.arenaJoinGate("class").ok).toBe(true);
    for (let i = 0; i < 20; i++) reg.redeemFailed("class");
    expect(reg.arenaJoinGate("class").ok).toBe(false);
    for (let i = 0; i < 40; i++) {
      const claimArena = () =>
        reg.claimCreate("owner" + i, "key", HASH, "room" + i, clock.now, true);
      expect(claimArena().ok).toBe(true);
      expect(claimArena().ok).toBe(true);
    }
    clock.now += 7200000;
    reg.prune();
    expect(reg.claimCreate("other", "key", HASH, "last", clock.now, true)).toEqual({
      ok: false,
      code: "RATE_LIMITED",
    });
    expect(reg.claimCreate("other", "board", HASH, "board").ok).toBe(true);
    clock.now += LIMITS.hardMs;
    expect(reg.claimCreate("other", "key", HASH, "last", clock.now, true).ok).toBe(true);
  });
  test("Board and Arena have separate active-room caps so Arena recovery lists its blockers", () => {
    const { reg } = registry();
    const board = (key: string, room: string) => reg.claimCreate("sub-1", key, HASH, room);
    const arena = (key: string, room: string) =>
      reg.claimCreate("sub-1", "arena:" + key, HASH, room, undefined, true);
    expect(board("b1", "board-1").ok).toBe(true);
    expect(board("b2", "board-2").ok).toBe(true);
    expect(board("b3", "board-3")).toEqual({ ok: false, code: "ROOM_LIMIT" });
    expect(arena("a1", "arena-1").ok).toBe(true);
    expect(arena("a2", "arena-2").ok).toBe(true);
    expect(arena("a3", "arena-3")).toEqual({ ok: false, code: "ROOM_LIMIT" });
    reg.addOwner("sub-1", "arena-1", undefined, true);
    reg.addOwner("sub-1", "arena-2", undefined, true);
    expect(reg.owned("sub-1", true)).toEqual(["arena-1", "arena-2"]);
    // The Arena cap does not hide or consume Board capacity.
    expect(board("b4", "board-4").ok).toBe(false);
  });

  test("an unclaimed Arena remains available to account recovery and erasure after Board expiry", () => {
    const { reg, clock } = registry();
    reg.addOwner("owner", "arena", clock.now, true);
    clock.now += LIMITS.hardMs + 3600001;
    reg.prune();
    expect(reg.owned("owner")).toEqual([]);
    expect(reg.owned("owner", true)).toEqual(["arena"]);
    clock.now += LIMITS.hardMs;
    reg.prune();
    expect(reg.owned("owner", true)).toEqual([]);
  });
});
