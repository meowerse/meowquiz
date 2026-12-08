import { describe, expect, test } from "bun:test";
import { idleView } from "../contracts/session";
import { SYNC_PROTOCOL_VERSION, type SyncMessage } from "../contracts/sync";
import { decideMessage, HOST_LEASE_MS, leaseExpired, type HostLatch } from "./latch";

const view = idleView("s", 1);

function snapshot(
  seq: number,
  epoch = "host-1",
  sessionId = "s",
): Extract<SyncMessage, { type: "snapshot" }> {
  return {
    type: "snapshot",
    version: SYNC_PROTOCOL_VERSION,
    epoch,
    sessionId,
    seq,
    view: { ...view, seq },
  };
}

const latch = (overrides: Partial<HostLatch> = {}): HostLatch => ({
  epoch: "host-1",
  sessionId: "s",
  lastSeq: 5,
  seenAt: 1000,
  ...overrides,
});

describe("host latch", () => {
  test("first snapshot latches the host", () => {
    const decision = decideMessage(null, snapshot(1), 1000);
    expect(decision).toEqual({
      kind: "apply",
      latch: { epoch: "host-1", sessionId: "s", lastSeq: 1, seenAt: 1000 },
    });
  });

  test("a live first host cannot be hijacked by a second operator tab", () => {
    const decision = decideMessage(latch({ seenAt: 1000 }), snapshot(1, "host-2"), 3000);
    expect(decision.kind).toBe("ignore");
  });

  test("a new epoch takes over after the lease expires", () => {
    const decision = decideMessage(
      latch({ seenAt: 1000 }),
      snapshot(1, "host-2"),
      1000 + HOST_LEASE_MS + 1,
    );
    expect(decision.kind).toBe("apply");
    if (decision.kind !== "apply") throw new Error("ожидалось применение");
    expect(decision.latch.epoch).toBe("host-2");
  });

  test("the same host may switch sessions even with a lower sequence", () => {
    const decision = decideMessage(latch(), snapshot(1, "host-1", "new-game"), 2000);
    expect(decision.kind).toBe("apply");
    if (decision.kind !== "apply") throw new Error("ожидалось применение");
    expect(decision.latch.sessionId).toBe("new-game");
  });

  test("stale messages within one host are ignored", () => {
    expect(decideMessage(latch(), snapshot(4), 2000).kind).toBe("ignore");
    expect(decideMessage(latch(), snapshot(6), 2000).kind).toBe("apply");
  });

  test("bye clears only the latched host", () => {
    expect(
      decideMessage(latch(), { type: "bye", epoch: "host-2", sessionId: "s" }, 2000).kind,
    ).toBe("ignore");
    expect(
      decideMessage(latch(), { type: "bye", epoch: "host-1", sessionId: "s" }, 2000).kind,
    ).toBe("clear");
    expect(decideMessage(null, { type: "hello", version: 1 }, 2000).kind).toBe("ignore");
  });
});

describe("lease renewal", () => {
  test("an equal sequence number does not renew a dead host's lease", () => {
    const decision = decideMessage(latch({ seenAt: 1000 }), snapshot(5), 9000);
    expect(decision).toEqual({ kind: "apply", latch: latch({ seenAt: 1000 }) });
    const after = decideMessage(
      latch({ seenAt: 1000 }),
      snapshot(1, "host-2"),
      1000 + HOST_LEASE_MS + 1,
    );
    expect(after.kind).toBe("apply");
  });

  test("a strictly newer sequence number renews it", () => {
    expect(decideMessage(latch({ seenAt: 1000 }), snapshot(6), 9000)).toEqual({
      kind: "apply",
      latch: latch({ lastSeq: 6, seenAt: 9000 }),
    });
  });
});

describe("lease expiry", () => {
  test("a silent host expires strictly after the lease", () => {
    expect(leaseExpired(latch({ seenAt: 1000 }), 1000 + HOST_LEASE_MS)).toBe(false);
    expect(leaseExpired(latch({ seenAt: 1000 }), 1000 + HOST_LEASE_MS + 1)).toBe(true);
  });
});
