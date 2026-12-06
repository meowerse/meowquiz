import type { SessionView } from "./session";

/** Host -> audience protocol. The host is authoritative; viewers only apply. */

export const SYNC_CHANNEL = "meowquiz-session";
export const SYNC_PROTOCOL_VERSION = 1;

export type SyncMessage =
  | { type: "hello"; version: number }
  | { type: "snapshot"; version: number; seq: number; view: SessionView }
  | { type: "patch"; version: number; seq: number; view: SessionView }
  | { type: "bye" };

export function isSyncMessage(value: unknown): value is SyncMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { type?: unknown };
  return (
    candidate.type === "hello" ||
    candidate.type === "snapshot" ||
    candidate.type === "patch" ||
    candidate.type === "bye"
  );
}

/** True when a message must be applied (newer sequence, or a full snapshot). */
export function shouldApply(lastSeq: number, message: SyncMessage): boolean {
  if (message.type === "snapshot") return true;
  if (message.type === "patch") return message.seq > lastSeq;
  return false;
}
