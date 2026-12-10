/**
 * The browser-side sessions (src/sync/connected) driven by REAL frames from the room core, over
 * fake sockets and a fake clock: no sleeps, no network.
 */
import { describe, expect, test } from "bun:test";
import { RemoteSession } from "../src/sync/connected/remote-session";
import { RoomLink, type SocketLike, type Timers } from "../src/sync/connected/socket";
import { ViewerSession } from "../src/sync/connected/viewer-session";
import { SUBPROTOCOL } from "./protocol";
import { createHarness, drive, sendFrame, viewer } from "./test-fixtures";

class FakeSocket implements SocketLike {
  sent: string[] = [];
  closed: number | null = null;
  private readonly handlers: Record<string, ((event: never) => void)[]> = {};
  readonly url: string;
  readonly protocols: string[];
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    (this.handlers[type] ??= []).push(listener);
  }
  private fire(type: string, event?: unknown): void {
    for (const handler of this.handlers[type] ?? []) handler(event as never);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    this.closed = code;
  }
  open(): void {
    this.fire("open");
  }
  deliver(data: unknown): void {
    this.fire("message", { data });
  }
  drop(code: number): void {
    this.fire("close", { code });
  }
  frames(): Record<string, unknown>[] {
    return this.sent.filter((s) => s !== "hb").map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function rig() {
  const sockets: FakeSocket[] = [];
  const queue: { at: number; fn: () => void; id: number }[] = [];
  const clock = { now: 5_000_000, id: 0 };
  const timers: Timers = {
    now: () => clock.now,
    set: (fn, ms) => {
      clock.id += 1;
      queue.push({ at: clock.now + ms, fn, id: clock.id });
      return clock.id;
    },
    clear: (handle) => {
      const i = queue.findIndex((q) => q.id === handle);
      if (i >= 0) queue.splice(i, 1);
    },
  };
  return {
    sockets,
    timers,
    open: (url: string, protocols: string[]): SocketLike => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    last: () => sockets.at(-1) as FakeSocket,
    advance(ms: number): void {
      const end = clock.now + ms;
      for (;;) {
        queue.sort((a, b) => a.at - b.at);
        const next = queue[0];
        if (!next || next.at > end) break;
        queue.shift();
        clock.now = next.at;
        next.fn();
      }
      clock.now = end;
    },
    clock,
  };
}

const ROOM_URL = "ws://x/api/rooms/r1/ws";

function setupViewer() {
  const h = createHarness();
  const v = viewer(h);
  const r = rig();
  const session = new ViewerSession(
    { roomId: "r1", token: v.token },
    {
      url: ROOM_URL,
      open: r.open,
      timers: r.timers,
      random: () => 0.5,
      localNow: () => r.clock.now,
    },
  );
  session.start();
  r.last().open();
  return { h, v, r, session };
}

const snapshotFor = (h: ReturnType<typeof createHarness>, id: string): string =>
  h.core.snapshot(id);

function setupRemote() {
  const h = createHarness();
  const r = rig();
  let n = 0;
  const session = new RemoteSession(h.owner.token, {
    url: ROOM_URL,
    open: r.open,
    timers: r.timers,
    random: () => 0.5,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    localNow: () => r.clock.now,
  });
  session.start();
  r.last().open();
  r.last().deliver(h.core.snapshot(h.owner.deviceId));
  return { h, r, session };
}

describe("ViewerSession against real room frames", () => {
  test("connects with the versioned subprotocol and token, sends only resume, renders only valid frames", () => {
    const { h, v, r, session } = setupViewer();
    const socket = r.last();
    expect(socket.protocols).toEqual([SUBPROTOCOL, `tok.${v.token}`]);
    expect(socket.frames()).toEqual([{ t: "resume", rev: 0 }]);
    socket.deliver(snapshotFor(h, v.deviceId));
    expect(session.get().link).toBe("live");
    expect(session.get().view?.stage).toBe("board");
  });

  test("before reveal the rendered view never holds an answer or a note; after reveal only that answer", () => {
    const { h, v, r, session } = setupViewer();
    const socket = r.last();
    socket.deliver(snapshotFor(h, v.deviceId));
    drive(h, { type: "select_question", theme: 0, question: 0 });
    socket.deliver(h.core.viewerState());
    const before = JSON.stringify(session.get());
    expect(before).not.toMatch(/ANS_|NOTE_/);
    expect(session.get().view?.stage).toBe("question");
    drive(h, { type: "reveal_answer" });
    socket.deliver(h.core.viewerState());
    const after = JSON.stringify(session.get());
    expect(after).toContain("ANS_0_0_x9");
    expect(after).not.toMatch(/NOTE_|ANS_[0-9]_[1-9]|ANS_[1-9]/);
  });

  test("a reconnect snapshot after the next question opens shows the current state, never the old answer", () => {
    const { h, v, r, session } = setupViewer();
    drive(h, { type: "select_question", theme: 0, question: 0 });
    drive(h, { type: "reveal_answer" });
    drive(h, { type: "award_points", correct: true });
    drive(h, { type: "continue" });
    drive(h, { type: "select_question", theme: 0, question: 2 });
    r.last().drop(1006);
    r.advance(1000);
    const fresh = r.last();
    fresh.open();
    // the second connection resumes with the revision and audience quiz it already knows
    fresh.deliver(snapshotFor(h, v.deviceId));
    expect(JSON.stringify(session.get())).not.toMatch(/ANS_|NOTE_/);
    expect(session.get().view?.open).toEqual({ themeIndex: 0, questionIndex: 2 });
  });

  test("a frame that fails validation (leaked key) is dropped, the last good view stays", () => {
    const { h, v, r, session } = setupViewer();
    const socket = r.last();
    socket.deliver(snapshotFor(h, v.deviceId));
    const good = session.get().view;
    const tampered = JSON.parse(h.core.viewerState()) as { view: Record<string, unknown> };
    tampered.view["answerText"] = "LEAK";
    tampered.view["reveal"] = "yes";
    socket.deliver(JSON.stringify(tampered));
    expect(session.get().view).toBe(good);
    // and it asked for a clean resync
    expect(socket.frames().at(-1)).toEqual({ t: "resume", rev: 0 });
  });

  test("schema drift cannot loop: resyncs stop after a few bad frames in a row", () => {
    const { h, v, r, session } = setupViewer();
    const socket = r.last();
    socket.deliver(snapshotFor(h, v.deviceId));
    const good = session.get().view;
    const sent = socket.frames().length;
    const tampered = JSON.parse(h.core.viewerState()) as {
      rev: number;
      view: Record<string, unknown>;
    };
    tampered.rev += 1;
    tampered.view["answerText"] = "LEAK";
    tampered.view["reveal"] = "yes";
    for (let i = 0; i < 20; i += 1) socket.deliver(JSON.stringify(tampered));
    expect(socket.frames().length - sent).toBe(3);
    expect(session.get().view).toBe(good);
  });

  test("an older state frame never regresses the screen", () => {
    const { h, v, r, session } = setupViewer();
    const socket = r.last();
    const stale = h.core.viewerState();
    drive(h, { type: "select_question", theme: 1, question: 1 });
    socket.deliver(snapshotFor(h, v.deviceId));
    socket.deliver(stale);
    expect(session.get().view?.stage).toBe("question");
  });

  test("server clock skew of 10 minutes does not move the countdown", () => {
    const { h, v, r, session } = setupViewer();
    drive(h, { type: "select_question", theme: 0, question: 0 });
    drive(h, { type: "start_timer", seconds: 30 });
    const frame = JSON.parse(snapshotFor(h, v.deviceId)) as {
      serverNow: number;
      view: { timerEndsAt: number };
    };
    const remaining = frame.view.timerEndsAt - frame.serverNow;
    for (const skew of [600_000, -600_000]) {
      // the room's whole clock (and so every deadline) is 10 minutes away from this device
      const shifted = {
        ...frame,
        serverNow: frame.serverNow + skew,
        view: { ...frame.view, timerEndsAt: frame.view.timerEndsAt + skew },
      };
      r.last().deliver(JSON.stringify(shifted));
      expect((session.get().view?.timerEndsAt ?? 0) - r.clock.now).toBe(remaining);
    }
  });

  test("lost connection: stale (last view kept), reconnect with backoff, live again", () => {
    const { h, v, r, session } = setupViewer();
    r.last().deliver(snapshotFor(h, v.deviceId));
    expect(session.get().link).toBe("live");
    r.last().drop(1006);
    expect(session.get().link).toBe("stale");
    expect(session.get().view).not.toBeNull();
    r.advance(999);
    expect(r.sockets).toHaveLength(1);
    r.advance(2);
    expect(r.sockets).toHaveLength(2);
    r.last().drop(1006); // second failure: 2 s
    r.advance(1999);
    expect(r.sockets).toHaveLength(2);
    r.advance(2);
    expect(r.sockets).toHaveLength(3);
    r.last().open();
    r.last().deliver(snapshotFor(h, v.deviceId));
    expect(session.get().link).toBe("live");
  });

  test("a half-open connection (no frames, no close) turns stale instead of pretending live", () => {
    const { h, v, r, session } = setupViewer();
    r.last().deliver(snapshotFor(h, v.deviceId));
    expect(session.get().link).toBe("live");
    r.advance(20_000);
    expect(r.sockets[0]?.sent).toContain("hb");
    r.advance(41_000);
    expect(session.get().link).toBe("stale");
    expect(r.sockets[0]?.closed).toBe(4000);
    r.advance(1100);
    expect(r.sockets.length).toBeGreaterThan(1);
  });

  test("revoked (4001) and closed (4002) end the session with no reconnect; 4003 reconnects at once", () => {
    for (const [code, reason] of [
      [4001, "revoked"],
      [4002, "closed"],
    ] as const) {
      const { r, session } = setupViewer();
      r.last().drop(code);
      r.advance(60_000);
      expect([r.sockets.length, session.get().link, session.get().ended]).toEqual([
        1,
        "ended",
        reason,
      ]);
    }
    const { r } = setupViewer();
    r.last().drop(4003);
    expect(r.sockets).toHaveLength(2);
  });

  test("a `closed` frame ends the session and stops the socket", () => {
    const { r, session } = setupViewer();
    r.last().deliver(JSON.stringify({ t: "closed", reason: "closed" }));
    expect([session.get().link, session.get().ended]).toEqual(["ended", "closed"]);
    expect(r.sockets[0]?.closed).toBe(1000);
  });
});

describe("RemoteSession (operator phone)", () => {
  test("gets the full quiz, sends one command at a time, ack frees the next", () => {
    const { r, session } = setupRemote();
    expect(session.get().quiz?.themes).toHaveLength(4);
    expect(session.command({ type: "select_question", theme: 0, question: 0 })).toBe(true);
    expect(session.command({ type: "reveal_answer" })).toBe(false);
    const sent = r.last().frames().at(-1);
    expect(sent).toMatchObject({ t: "cmd", rev: 0, epoch: 1 });
    r.last().deliver(JSON.stringify({ t: "ack", id: sent?.["id"], rev: 1, replay: false }));
    expect(session.get().pending).toBe(false);
    expect(session.command({ type: "reveal_answer" })).toBe(true);
  });

  test("after a reconnect the unacked frame is resent unchanged and the server replays it", () => {
    const { h, r, session } = setupRemote();
    session.command({ type: "select_question", theme: 0, question: 0 });
    const original = r.last().frames().at(-1);
    // the server applied it but the ack was lost
    const applied = sendFrame(h.core, h.owner.deviceId, original);
    expect(JSON.parse(applied.reply[0] ?? "{}")).toMatchObject({ t: "ack", replay: false });
    r.last().drop(1006);
    r.advance(1000);
    r.last().open();
    r.last().deliver(h.core.snapshot(h.owner.deviceId));
    const resent = r.last().frames().at(-1);
    expect(resent).toEqual(original);
    const replay = sendFrame(h.core, h.owner.deviceId, resent);
    expect(JSON.parse(replay.reply[0] ?? "{}")).toMatchObject({ t: "ack", replay: true });
    r.last().deliver(replay.reply[0]);
    expect(session.get().pending).toBe(false);
  });

  test("a nack shows its code, frees the controls and re-reads the room", () => {
    const { h, r, session } = setupRemote();
    session.command({ type: "reveal_answer" }); // nothing is open: invalid
    const sent = r.last().frames().at(-1) ?? {};
    const out = sendFrame(h.core, h.owner.deviceId, sent);
    r.last().deliver(out.reply[0]);
    expect(session.get().lastError).toBe("INVALID_TRANSITION");
    expect(session.get().pending).toBe(false);
    expect(r.last().frames().at(-1)).toEqual({ t: "resume", rev: 0, quizRev: expect.any(String) });
  });

  test("an old operator is rejected after a takeover (STALE_EPOCH) and sees who has control", () => {
    const { h, r, session } = setupRemote();
    const priv = h.core.redeemPrivileged(
      (() => {
        const out = sendFrame(h.core, h.owner.deviceId, {
          t: "admin",
          id: crypto.randomUUID(),
          a: { type: "mint", kind: "privileged" },
        });
        const op = out.registry?.[0];
        if (!op || op.op !== "register") throw new Error("no code");
        return op.code;
      })(),
      "cohost-sub",
    );
    if (!priv.ok) throw new Error(priv.code);
    // the owner releases, the co-host takes over
    sendFrame(h.core, h.owner.deviceId, { t: "release", id: crypto.randomUUID(), epoch: 1 });
    sendFrame(h.core, priv.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 2 });
    // the old operator's UI still believes epoch 1 and sends a command
    session.command({ type: "select_question", theme: 0, question: 0 });
    const out = sendFrame(h.core, h.owner.deviceId, r.last().frames().at(-1));
    r.last().deliver(out.reply[0]);
    expect(session.get().lastError).toBe("STALE_EPOCH");
  });
});

describe("RoomLink", () => {
  test("backoff caps at 15 s", () => {
    const r = rig();
    const states: string[] = [];
    const link = new RoomLink({
      url: ROOM_URL,
      token: "t",
      role: "viewer",
      hello: () => ({ t: "resume", rev: 0 }),
      onFrame: () => undefined,
      onState: (s) => states.push(s),
      open: r.open,
      timers: r.timers,
      random: () => 0.5,
    });
    link.start();
    for (const wait of [1000, 2000, 4000, 8000, 15000, 15000]) {
      r.last().drop(1006);
      r.advance(wait);
    }
    expect(r.sockets).toHaveLength(7);
    expect(states[0]).toBe("connecting");
  });
});

describe("RemoteSession: ordering and the session-required close", () => {
  test("an older state frame never regresses the host; a same-revision frame (presence) still applies", () => {
    const { h, r, session } = setupRemote();
    const socket = r.last();
    drive(h, { type: "select_question", theme: 0, question: 0 });
    const one = h.core.privState(h.owner.deviceId);
    drive(h, { type: "reveal_answer" });
    const two = h.core.privState(h.owner.deviceId);
    socket.deliver(two);
    socket.deliver(one); // a late frame of an earlier revision (fan-out awaited a session check)
    expect(session.get().rev).toBe(2);
    expect(session.get().view?.reveal).toBe(true);
    h.clock.now += 5_000;
    socket.deliver(h.core.privState(h.owner.deviceId)); // same revision, newer content
    expect(session.get().serverNow).toBe(h.clock.now);
  });

  test("close 4401 ends the link as `signin` (no reconnect loop); 4001 stays `revoked`", () => {
    const { r, session } = setupRemote();
    r.last().drop(4401);
    expect(session.get()).toMatchObject({ link: "ended", ended: "signin" });
    r.advance(60_000);
    expect(r.sockets).toHaveLength(1);
    const second = setupRemote();
    second.r.last().drop(4001);
    expect(second.session.get().ended).toBe("revoked");
  });

  test("close 1013 (library unreachable) keeps the place: stale, then it reconnects", () => {
    const { r, session } = setupRemote();
    r.last().drop(1013);
    expect(session.get().link).toBe("stale");
    r.advance(60_000);
    expect(r.sockets.length).toBeGreaterThan(1);
  });
});
