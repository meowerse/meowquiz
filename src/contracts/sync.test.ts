import { describe, expect, test } from "bun:test";
import { idleView, type SessionView } from "./session";
import {
  isSessionView,
  isSyncMessage,
  shouldApply,
  SYNC_PROTOCOL_VERSION,
  type SyncMessage,
} from "./sync";

function snapshot(
  seq: number,
  overrides: Partial<Extract<SyncMessage, { type: "snapshot" }>> = {},
): Extract<SyncMessage, { type: "snapshot" }> {
  const view: SessionView = idleView("s", seq, "dark");
  return {
    type: "snapshot",
    version: SYNC_PROTOCOL_VERSION,
    epoch: "host-1",
    sessionId: "s",
    seq,
    view,
    ...overrides,
  };
}

function patch(seq: number): Extract<SyncMessage, { type: "patch" }> {
  return { ...snapshot(seq), type: "patch" };
}

describe("sync guard", () => {
  test("accepts a valid snapshot and rejects malformed payloads", () => {
    expect(isSyncMessage(snapshot(1))).toBe(true);
    expect(isSyncMessage({ type: "snapshot", version: 1 })).toBe(false);
    expect(isSyncMessage({ type: "snapshot", version: 99, sessionId: "s", seq: 1, view: {} })).toBe(
      false,
    );
    expect(isSyncMessage({ type: "hello", version: 1 })).toBe(true);
    expect(isSyncMessage({ type: "bye", epoch: "host-1", sessionId: "s" })).toBe(true);
    expect(isSyncMessage({ type: "bye", sessionId: "s" })).toBe(false);
    expect(isSyncMessage("nope")).toBe(false);
    expect(isSyncMessage({ type: "patch", version: 1, sessionId: "s", seq: -1, view: {} })).toBe(
      false,
    );
  });

  test("rejects reveal=true without an answer payload", () => {
    const view = { ...idleView("s", 1, "dark"), reveal: true } as unknown;
    expect(isSessionView(view)).toBe(false);
    expect(
      isSessionView({
        ...idleView("s", 1, "dark"),
        reveal: true,
        answerText: "x",
        correctOption: null,
      }),
    ).toBe(true);
  });

  test("accepts a well-formed verdict and rejects mismatched stages", () => {
    const verdict = { correct: true, awarded: 200, teamName: "A", returnAt: null, returnMs: 0 };
    const armed = { ...verdict, returnAt: 5000, returnMs: 5000 };
    expect(isSessionView({ ...idleView("s", 1, "dark"), stage: "verdict", verdict: armed })).toBe(
      true,
    );
    for (const bad of [
      { ...armed, returnAt: Number.NaN },
      { ...armed, returnMs: -1 },
      { ...verdict, returnAt: "5" },
    ]) {
      expect(isSessionView({ ...idleView("s", 1, "dark"), stage: "verdict", verdict: bad })).toBe(
        false,
      );
    }
    expect(
      isSessionView({
        ...idleView("s", 1, "dark"),
        stage: "verdict",
        verdict,
      }),
    ).toBe(true);
    expect(
      isSessionView({
        ...idleView("s", 1, "dark"),
        stage: "verdict",
        verdict: null,
      }),
    ).toBe(false);
    expect(
      isSessionView({
        ...idleView("s", 1, "dark"),
        stage: "board",
        verdict,
      }),
    ).toBe(false);
    expect(
      isSessionView({
        ...idleView("s", 1, "dark"),
        stage: "verdict",
        verdict: { ...verdict, awarded: Number.NaN },
      }),
    ).toBe(false);
  });

  test("ordering drops stale patches and snapshots", () => {
    expect(shouldApply(5, patch(6))).toBe(true);
    expect(shouldApply(5, patch(5))).toBe(false);
    expect(shouldApply(5, patch(4))).toBe(false);
    expect(shouldApply(5, snapshot(4))).toBe(false);
    expect(shouldApply(5, snapshot(5))).toBe(true);
    expect(shouldApply(5, snapshot(6))).toBe(true);
    expect(shouldApply(0, { type: "hello", version: 1 })).toBe(false);
  });
});

describe("viewer host addressing", () => {
  test("viewer messages may carry a string host id", () => {
    expect(isSyncMessage({ type: "viewer-ping", version: SYNC_PROTOCOL_VERSION })).toBe(true);
    expect(
      isSyncMessage({ type: "viewer-ping", version: SYNC_PROTOCOL_VERSION, hostId: "h" }),
    ).toBe(true);
    expect(isSyncMessage({ type: "viewer-bye", version: SYNC_PROTOCOL_VERSION, hostId: 1 })).toBe(
      false,
    );
  });
});
