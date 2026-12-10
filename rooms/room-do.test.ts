/**
 * The Room Durable Object over fakes: fake sockets, bun:sqlite storage, a fake SESSION binding and
 * a fake clock (`setSystemTime`). No network, no sleeps. `room-do.ts` needs Workers types, which
 * this (Bun) config does not load, so it is imported through a variable specifier.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Env, SessionResolver, SessionState } from "./env";
import { CLOSE, SUBPROTOCOL } from "./protocol";
import type { RoomCore } from "./room-core";
import { markedQuiz } from "./test-fixtures";
import { bunSql } from "./test-sql";
import { newToken } from "./util";

class FakeSocket {
  tags: string[] = [];
  att: unknown = null;
  sent: string[] = [];
  closed: number | null = null;
  send(text: string): void {
    if (this.closed !== null) throw new Error("closed");
    this.sent.push(text);
  }
  close(code: number): void {
    if (this.closed !== null) throw new Error("closed");
    this.closed = code;
  }
  serializeAttachment(value: unknown): void {
    this.att = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.att;
  }
  frames(): { t: string; rev?: number; id?: string }[] {
    return this.sent.map((s) => JSON.parse(s) as { t: string });
  }
}

class FakeCtx {
  readonly db = new Database(":memory:");
  readonly sockets: FakeSocket[] = [];
  alarm: number | null = null;
  readonly id = { toString: () => "room-1" };
  readonly storage = {
    sql: bunSql(this.db),
    transactionSync: <T>(fn: () => T): T => this.db.transaction(fn)(),
    setAlarm: async (at: number): Promise<void> => void (this.alarm = at),
    getAlarm: async (): Promise<number | null> => this.alarm,
    deleteAlarm: async (): Promise<void> => void (this.alarm = null),
    deleteAll: async (): Promise<void> => {
      const tables = this.db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[];
      for (const { name } of tables) this.db.exec(`DROP TABLE ${name}`);
    },
  };
  setWebSocketAutoResponse(): void {}
  getWebSockets(tag?: string): FakeSocket[] {
    return this.sockets.filter((s) => s.closed === null && (!tag || s.tags.includes(tag)));
  }
  acceptWebSocket(ws: FakeSocket, tags: string[]): void {
    ws.tags = tags;
    this.sockets.push(ws);
  }
}

Object.assign(globalThis, {
  WebSocketPair: class {
    0 = new FakeSocket();
    1 = new FakeSocket();
  },
  WebSocketRequestResponsePair: class {
    request = "";
  },
});

interface RoomLike {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: FakeSocket, message: string): Promise<void>;
  core: RoomCore;
}
type RoomCtor = new (ctx: FakeCtx, env: Env) => RoomLike;
const spec = "./room-do";
const { Room } = (await import(spec)) as { Room: RoomCtor };

/** A fake library: `live` is the truth `check` answers from; `late` holds answers back. */
class FakeSession implements SessionResolver {
  readonly live = new Map<string, SessionState>();
  readonly calls: string[][] = [];
  fail = false;
  /** The next `check` that names this sref waits for the promise (one shot). */
  hold: { sref: string; until: Promise<void> } | null = null;
  resolve = async (): Promise<never> => {
    throw new Error("rooms never call resolve from the Room");
  };
  check = async (srefs: string[]): Promise<Record<string, SessionState>> => {
    this.calls.push(srefs);
    if (this.fail) throw new Error("library down");
    const held = this.hold;
    if (held && srefs.includes(held.sref)) {
      this.hold = null;
      await held.until;
    }
    return Object.fromEntries(
      srefs.flatMap((s) => {
        const state = this.live.get(s);
        return state ? [[s, state] as const] : [];
      }),
    );
  };
}

const T0 = 1_800_000_000_000;
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const principal = (sub: string, sref: string, authTime = nowSeconds()) => ({
  "x-room-sub": sub,
  "x-room-sref": sref,
  "x-room-auth-time": String(authTime),
});
const select = (rev: number, epoch = 1) => ({
  t: "cmd",
  id: crypto.randomUUID(),
  rev,
  epoch,
  c: { type: "adjust_score", team: 0, delta: 1 },
});

function rig() {
  const ctx = new FakeCtx();
  const session = new FakeSession();
  const env = {
    ENVIRONMENT: "production",
    ROOM_AUTH: "bff",
    ROOM: {},
    REGISTRY: { idFromName: () => "r", get: () => ({ fetch: async () => Response.json(true) }) },
    SESSION: session,
  } as unknown as Env;
  const room = new Room(ctx, env);
  const post = (path: string, headers: Record<string, string>, body = "") =>
    room.fetch(new Request(`https://room.internal${path}`, { method: "POST", headers, body }));
  async function create(sref = "S1") {
    const token = newToken();
    const response = await post(
      "/create",
      { ...principal("owner", sref), "x-device-token": token },
      JSON.stringify({ quiz: markedQuiz(), teams: ["A", "B"] }),
    );
    expect(response.status).toBe(201);
    session.live.set(sref, { state: "live", sub: "owner" });
    return { token, ...((await response.json()) as { deviceId: string }) };
  }
  async function connect(token: string, headers: Record<string, string> = {}) {
    const before = ctx.sockets.length;
    const response = await room.fetch(
      new Request("https://room.internal/ws", {
        headers: {
          upgrade: "websocket",
          "sec-websocket-protocol": `${SUBPROTOCOL}, tok.${token}`,
          ...headers,
        },
      }),
    );
    expect(response.status).toBe(101);
    const socket = ctx.sockets[before] as FakeSocket;
    return socket;
  }
  const send = (ws: FakeSocket, frame: unknown) => room.webSocketMessage(ws, JSON.stringify(frame));
  const revision = (): number =>
    (ctx.db.query("SELECT revision FROM game").get() as { revision: number }).revision;
  return { ctx, room, session, post, create, connect, send, revision };
}

beforeEach(() => setSystemTime(new Date(T0)));
afterEach(() => setSystemTime());

describe("upgrade: the cookie principal is the authority for privileged devices", () => {
  test("no principal (absent or foreign Origin at the Worker) closes a privileged device with 4401", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token); // the Worker set no x-room-* headers
    expect(ws.closed).toBe(CLOSE.sessionRequired);
    // a client-supplied sref header is a header like any other here: without sub it never binds
    const forged = await r.connect(owner.token, { "x-room-sref": "S1" });
    expect(forged.closed).toBe(CLOSE.sessionRequired);
  });

  test("auth unavailable (library down at the Worker) closes a privileged device with the RETRYABLE 1013, never 4401", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, { "x-room-auth": "unavailable" });
    expect(ws.closed).toBe(CLOSE.unavailable);
    expect(CLOSE.unavailable).not.toBe(CLOSE.sessionRequired);
  });

  test("a bound principal connects; another account never does", async () => {
    const r = rig();
    const owner = await r.create();
    expect((await r.connect(owner.token, principal("owner", "S1"))).closed).toBeNull();
    const other = await r.connect(owner.token, principal("mallory", "S9"));
    expect(other.closed).toBe(CLOSE.sessionRequired);
  });

  test("owner rebind needs authTime <= 300 s; an operator rebinds without it", async () => {
    const r = rig();
    const owner = await r.create();
    const operatorResponse = await r.post("/operators", principal("owner", "S1"));
    const operator = (await operatorResponse.json()) as { token: string; deviceId: string };
    // a new session S2 (every login issues one), logged in long ago
    const old = nowSeconds() - 3600;
    expect((await r.connect(owner.token, principal("owner", "S2", old))).closed).toBe(
      CLOSE.sessionRequired,
    );
    expect((await r.connect(operator.token, principal("owner", "S2", old))).closed).toBeNull();
    // a fresh login rebinds the owner device to the new session
    expect((await r.connect(owner.token, principal("owner", "S2"))).closed).toBeNull();
    const bound = r.room.core.bound(owner.deviceId);
    expect(bound?.sref).toBe("S2");
  });

  test("a device from before a recovery (stale generation) never rebinds", async () => {
    const r = rig();
    const owner = await r.create();
    const operator = (await (await r.post("/operators", principal("owner", "S1"))).json()) as {
      token: string;
    };
    const recovered = await r.post("/devices", principal("owner", "S1"));
    expect(recovered.status).toBe(200);
    const gen = (r.ctx.db.query("SELECT priv_gen FROM room").get() as { priv_gen: number })
      .priv_gen;
    expect(gen).toBe(2);
    // the old owner and the old operator are closed as revoked; neither can come back
    for (const token of [owner.token, operator.token]) {
      expect((await r.connect(token, principal("owner", "S1"))).closed).toBe(CLOSE.revoked);
    }
  });

  test("recovery closes the open sockets of every stale-generation device", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    await r.post("/devices", principal("owner", "S1"));
    expect(ws.closed).toBe(CLOSE.revoked);
  });

  test("a room created without a bound sref fails closed: its first command ends the socket", async () => {
    const r = rig();
    const token = newToken();
    await r.post(
      "/create",
      { "x-room-sub": "owner", "x-device-token": token },
      JSON.stringify({ quiz: markedQuiz(), teams: ["A"] }),
    );
    const ws = await r.connect(token, principal("owner", "S1"));
    // rebound at connect to S1 (live), so the create-time default no longer matters; unbind it
    r.ctx.db.exec("UPDATE devices SET sref='unbound:owner'");
    await r.send(ws, select(0));
    expect(ws.closed).toBe(CLOSE.sessionRequired);
    expect(r.revision()).toBe(0);
  });
});

describe("commands re-prove the session (uncached)", () => {
  test("after the session row is deleted a privileged command is refused and the socket ends", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    await r.send(ws, select(0));
    expect(r.revision()).toBe(1);
    r.session.live.delete("S1");
    await r.send(ws, select(1));
    expect(r.revision()).toBe(1);
    expect(ws.closed).toBe(CLOSE.sessionRequired);
    expect(ws.frames().some((f) => f.t === "ack" && f.rev === 2)).toBe(false);
  });

  test("a library outage refuses the command (fail closed) without ending the socket", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.fail = true;
    await r.send(ws, select(0));
    expect(r.revision()).toBe(0);
    expect(ws.closed).toBeNull();
    expect(ws.frames().at(-1)).toMatchObject({ t: "nack" });
  });
});

describe("junk frames never cost a library check", () => {
  test("malformed, oversize and unknown-shape command frames are answered by the core, `check` is not called", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.calls.length = 0;
    await r.room.webSocketMessage(ws, "{not json");
    await r.send(ws, { t: "cmd", id: "x" }); // no rev/epoch/command
    await r.send(ws, { ...select(0), c: { type: "no_such_command" } });
    await r.send(ws, { t: "admin", id: "y", a: "x".repeat(5000) }); // over the frame limit
    expect(r.session.calls).toEqual([]);
    expect(r.revision()).toBe(0);
  });

  test("a privileged socket has a frame budget: a flood ends with policy 1008, a well-formed command still checks", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.calls.length = 0;
    await r.send(ws, select(0));
    expect(r.session.calls.length).toBe(1);
    for (let i = 0; i < 400 && ws.closed === null; i++) await r.room.webSocketMessage(ws, "junk");
    expect(ws.closed).toBe(CLOSE.policy);
    expect(r.session.calls.length).toBe(1); // the flood cost no check
  });
});

describe("fan-out: private frames go only to live sessions", () => {
  test("an ended device is skipped and closed within 60 s on a fake clock", async () => {
    const r = rig();
    const owner = await r.create();
    const operator = (await (await r.post("/operators", principal("owner", "S1"))).json()) as {
      token: string;
    };
    r.session.live.set("S2", { state: "live", sub: "owner" });
    const ownerWs = await r.connect(owner.token, principal("owner", "S1"));
    const opWs = await r.connect(operator.token, principal("owner", "S2"));
    // inside the 60 s window: no check for S2, it still gets its frame
    setSystemTime(new Date(T0 + 30_000));
    r.session.live.delete("S2");
    await r.send(ownerWs, select(0));
    expect(opWs.closed).toBeNull();
    expect(opWs.frames().some((f) => f.t === "state")).toBe(true);
    expect(r.session.calls.flat()).not.toContain("S2");
    // past 60 s: the batch check ends S2; it gets no frame for this revision
    setSystemTime(new Date(T0 + 61_000));
    const seen = opWs.sent.length;
    await r.send(ownerWs, select(1));
    expect(opWs.closed).toBe(CLOSE.sessionRequired);
    expect(opWs.sent.length).toBe(seen);
    expect(ownerWs.closed).toBeNull();
  });

  test("a library blip keeps sending within 5 minutes of the last check, then ends the socket", async () => {
    const r = rig();
    const owner = await r.create();
    const operator = (await (await r.post("/operators", principal("owner", "S1"))).json()) as {
      token: string;
    };
    r.session.live.set("S2", { state: "live", sub: "owner" });
    const ownerWs = await r.connect(owner.token, principal("owner", "S1"));
    const opWs = await r.connect(operator.token, principal("owner", "S2"));
    setSystemTime(new Date(T0 + 70_000));
    await r.send(ownerWs, select(0)); // owner proves S1 live; S2 is stale and checks fine
    r.session.fail = true;
    setSystemTime(new Date(T0 + 140_000));
    const before = opWs.sent.length;
    // the command itself fails closed under an outage; use the core directly for the fan-out
    await (r.room as unknown as { pushPriv(): Promise<void> }).pushPriv();
    expect(opWs.closed).toBeNull();
    expect(opWs.sent.length).toBe(before + 1);
    setSystemTime(new Date(T0 + 70_000 + 6 * 60_000));
    await (r.room as unknown as { pushPriv(): Promise<void> }).pushPriv();
    expect(opWs.closed).toBe(CLOSE.sessionRequired);
  });

  test("a late `check` while a second command commits: no lost update; the frames carry their own revisions", async () => {
    const r = rig();
    const owner = await r.create();
    const operator = (await (await r.post("/operators", principal("owner", "S1"))).json()) as {
      token: string;
    };
    r.session.live.set("S2", { state: "live", sub: "owner" });
    const ownerWs = await r.connect(owner.token, principal("owner", "S1"));
    const opWs = await r.connect(operator.token, principal("owner", "S2"));
    setSystemTime(new Date(T0 + 61_000)); // S2 is stale: a fan-out must await its check
    const gate = Promise.withResolvers<void>();
    r.session.hold = { sref: "S2", until: gate.promise };
    const first = r.send(ownerWs, select(0)); // commits revision 1, then waits for the S2 check
    await Promise.resolve();
    await r.send(ownerWs, select(1)); // commits revision 2 and fans out while the first waits
    expect(r.revision()).toBe(2);
    gate.resolve();
    await first;
    const revs = opWs
      .frames()
      .filter((f) => f.t === "state")
      .map((f) => f.rev);
    // revision 2 overtook revision 1: exactly why clients drop a state frame that is not newer
    expect(revs).toEqual([2, 1]);
    expect(r.revision()).toBe(2);
  });
});

describe("account erased (`gone`)", () => {
  test("the owner's room is deleted at once", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.live.set("S1", { state: "gone" });
    await r.send(ws, select(0));
    expect(r.ctx.db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
    expect(ws.closed).not.toBeNull();
  });

  test("a co-host of another account only loses its own device; the room stays", async () => {
    const r = rig();
    const owner = await r.create();
    const ownerWs = await r.connect(owner.token, principal("owner", "S1"));
    const core = r.room.core;
    const outcome = core.handleFrame(
      owner.deviceId,
      JSON.stringify({
        t: "admin",
        id: crypto.randomUUID(),
        a: { type: "mint", kind: "privileged" },
      }),
    );
    const code = outcome.registry?.[0];
    if (!code || code.op !== "register") throw new Error("no code");
    const guest = core.redeemPrivileged(code.code, "guest", "SG");
    if (!guest.ok) throw new Error(guest.code);
    r.session.live.set("SG", { state: "live", sub: "guest" });
    const guestWs = await r.connect(guest.token, principal("guest", "SG"));
    r.session.live.set("SG", { state: "gone" });
    await r.send(guestWs, { t: "resume", rev: 0 });
    // resume is cached for 60 s: age the check, then it is re-proven
    setSystemTime(new Date(T0 + 61_000));
    await r.send(guestWs, { t: "resume", rev: 0 });
    expect(guestWs.closed).toBe(CLOSE.revoked);
    expect(ownerWs.closed).toBeNull();
    expect(core.isLive()).toBe(true);
    expect(core.authenticate(guest.token)).toBeNull();
  });
});
