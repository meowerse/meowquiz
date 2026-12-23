import { shouldApply, type SyncMessage } from "../contracts/sync";

/** How long a host may stay silent before a different host may take over. */
export const HOST_LEASE_MS = 10_000;

export interface HostLatch {
  epoch: string;
  sessionId: string;
  lastSeq: number;
  seenAt: number;
}

export const leaseExpired = (latch: HostLatch, now: number, leaseMs = HOST_LEASE_MS): boolean =>
  now - latch.seenAt > leaseMs;

export type LatchDecision =
  | { kind: "apply"; latch: HostLatch }
  | { kind: "clear" }
  | { kind: "ignore" };

/**
 * One projector belongs to one host. The first host is latched; a second
 * operator tab is ignored while the first one is still heartbeating. A host
 * reload sends `bye` (or goes silent past the lease), so the projector can
 * recover instead of freezing on a dead sequence.
 */
export function decideMessage(
  latch: HostLatch | null,
  message: SyncMessage,
  now: number,
  leaseMs = HOST_LEASE_MS,
): LatchDecision {
  if (message.type === "hello") return { kind: "ignore" };
  if (
    message.type === "viewer-ping" ||
    message.type === "viewer-bye" ||
    message.type === "viewer-video"
  ) {
    return { kind: "ignore" };
  }
  if (message.type === "bye") {
    return latch && message.epoch === latch.epoch ? { kind: "clear" } : { kind: "ignore" };
  }

  if (!latch) {
    return {
      kind: "apply",
      latch: {
        epoch: message.epoch,
        sessionId: message.sessionId,
        lastSeq: message.seq,
        seenAt: now,
      },
    };
  }

  const next = (): LatchDecision => ({
    kind: "apply",
    latch: {
      epoch: message.epoch,
      sessionId: message.sessionId,
      lastSeq: message.seq,
      seenAt: now,
    },
  });

  if (message.epoch !== latch.epoch) {
    return leaseExpired(latch, now, leaseMs) ? next() : { kind: "ignore" };
  }
  if (message.sessionId !== latch.sessionId) return next();
  if (!shouldApply(latch.lastSeq, message)) return { kind: "ignore" };
  // Re-reading the same stored snapshot must not renew a dead host's lease.
  if (message.seq === latch.lastSeq) return { kind: "apply", latch };
  return next();
}
