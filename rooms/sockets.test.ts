import { describe, expect, test } from "bun:test";
import {
  expireRoom,
  firstResume,
  spend,
  tryClose,
  trySend,
  VIEWER_BUDGET,
  type SocketLike,
} from "./sockets";
import { cmdFrame, createHarness, first, sendFrame, viewer } from "./test-fixtures";

/** A socket that was already closed: both send and close throw, like a real closed WebSocket. */
const dead: SocketLike = {
  send: () => {
    throw new Error("send on closed socket");
  },
  close: () => {
    throw new Error("close on closed socket");
  },
};

function live(log: string[], name: string): SocketLike {
  return {
    send: () => log.push(`send:${name}`),
    close: (code) => log.push(`close:${name}:${code}`),
  };
}

describe("I1: expiry survives dead sockets", () => {
  test("the stub really throws (so the guard below is not vacuous)", () => {
    expect(() => {
      for (const ws of [dead]) ws.send("x");
    }).toThrow();
    expect(trySend(dead, "x")).toBe(false);
    expect(() => tryClose(dead, 4002, "x")).not.toThrow();
  });

  test("alarm expiry completes: closed first, frames sent, deleted, then remaining sockets closed", async () => {
    const log: string[] = [];
    const sockets = [live(log, "a"), dead, live(log, "b")];
    const done = expireRoom({
      markClosed: () => log.push("markClosed"),
      closedFrame: () => "closed",
      sockets: () => sockets,
      closeRoomInRegistry: () => {
        log.push("registry");
        return Promise.resolve();
      },
      deleteAlarm: () => {
        log.push("deleteAlarm");
        return Promise.resolve();
      },
      deleteAll: () => {
        log.push("deleteAll");
        return Promise.resolve();
      },
    });
    // synchronously, before any await resolved: the room already refuses new work
    expect(log.slice(0, 3)).toEqual(["markClosed", "send:a", "send:b"]);
    await done;
    expect(log).toEqual([
      "markClosed",
      "send:a",
      "send:b",
      "registry",
      "deleteAlarm",
      "deleteAll",
      "close:a:4002",
      "close:b:4002",
    ]);
  });

  test("a closed room refuses commands, redeems and resumes from the moment it is marked", () => {
    const h = createHarness();
    const v = viewer(h);
    const code = (
      JSON.parse(h.core.snapshot(h.owner.deviceId)) as { priv: { codes: { code: string }[] } }
    ).priv.codes[0]?.code;
    h.core.markClosed();
    expect(
      first(sendFrame(h.core, h.owner.deviceId, cmdFrame(0, 1, { type: "reveal_answer" }))),
    ).toMatchObject({
      code: "ROOM_CLOSED",
    });
    expect(h.core.redeemViewer(code ?? "ABCDEFGH")).toEqual({ ok: false, code: "ROOM_CLOSED" });
    expect(
      h.core.handleFrame(v.deviceId, JSON.stringify({ t: "resume", rev: 0 })).close?.code,
    ).toBe(4002);
    expect(h.core.onAlarm()).toEqual({ action: "delete" });
  });
});

describe("M7: viewer frame budget", () => {
  test("the 21st frame inside 10 s is over budget; a new window resets it", () => {
    let budget = undefined as ReturnType<typeof spend>["budget"] | undefined;
    for (let i = 1; i <= VIEWER_BUDGET.frames; i += 1) {
      const next = spend(budget, 1000 + i);
      expect(next.over).toBe(false);
      budget = next.budget;
    }
    expect(spend(budget, 5000).over).toBe(true);
    expect(spend(budget, 1001 + VIEWER_BUDGET.windowMs).over).toBe(false);
  });
});

describe("host presence pushes", () => {
  test("only the first resume of a socket counts; repeats cost nothing", () => {
    const attachment: { seen?: true } = {};
    const resume = JSON.stringify({ t: "resume", rev: 0 });
    expect(firstResume(attachment, "not json")).toBe(false);
    expect(firstResume(attachment, JSON.stringify({ t: "ping" }))).toBe(false);
    expect(firstResume(attachment, resume)).toBe(true);
    attachment.seen = true;
    let extra = 0;
    for (let i = 0; i < 50; i += 1) if (firstResume(attachment, resume)) extra += 1;
    expect(extra).toBe(0);
  });
});
