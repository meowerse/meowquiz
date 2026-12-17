/**
 * The Room Durable Object over fakes: fake sockets, bun:sqlite storage, a fake SESSION binding and
 * a fake clock (`setSystemTime`). No network, no sleeps. `room-do.ts` needs Workers types, which
 * this (Bun) config does not load, so it is imported through a variable specifier.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Env, SessionResolver, SessionState } from "./env";
import { AUTH_OUTAGE_GRACE_MS, withinOutageGrace } from "./lifecycle";
import { arenaDefaults } from "../src/core/arena";
import { ARENA_PROTOCOL } from "../src/contracts/arena-transport";
import { parseSnapshot } from "../src/core/results";
import { arenaCreateSchema, resultFrames } from "./arena-protocol";
import { CLOSE, SUBPROTOCOL, LIMITS } from "./protocol";
import type { RoomCore, Sql, SqlValue } from "./room-core";
import { markedQuiz, mediaName, mediaQuiz } from "./test-fixtures";
import { NO_MEDIA, bunSql } from "./test-sql";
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
  autoResponse: { request: string; response: string } | null = null;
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
  private gate: Promise<unknown> = Promise.resolve();
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gate.then(fn);
    this.gate = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  setWebSocketAutoResponse(pair: { request: string; response: string }): void {
    this.autoResponse = { request: pair.request, response: pair.response };
  }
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
    request: string;
    response: string;
    constructor(request: string, response: string) {
      this.request = request;
      this.response = response;
    }
  },
});

interface RoomLike {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: FakeSocket, message: string): Promise<void>;
  alarm(): Promise<void>;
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
  pinMedia = NO_MEDIA.pinMedia;
  readonly unpinned: string[] = [];
  unpinMedia = async (roomId: string): Promise<void> => void this.unpinned.push(roomId);
  readMedia = NO_MEDIA.readMedia;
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
  c: { type: "adjust_score", teamId: "team-1", delta: 1 },
});

function rig() {
  const ctx = new FakeCtx();
  const session = new FakeSession();
  const registry = { fetch: async () => Response.json(true) };
  const env = {
    ENVIRONMENT: "production",
    ROOM_AUTH: "bff",
    ROOM: {},
    REGISTRY: { idFromName: () => "r", get: () => registry },
    SESSION: session,
  } as unknown as Env;
  let room = new Room(ctx, env);
  const wake = () => {
    room = new Room(ctx, env);
    return room;
  };
  const post = (path: string, headers: Record<string, string>, body = "") =>
    room.fetch(new Request(`https://room.internal${path}`, { method: "POST", headers, body }));
  async function create(sref = "S1", quiz: unknown = markedQuiz()) {
    const token = newToken();
    const response = await post(
      "/create",
      { ...principal("owner", sref), "x-device-token": token },
      JSON.stringify({ quiz, teams: ["A", "B"] }),
    );
    expect(response.status).toBe(201);
    session.live.set(sref, { state: "live", sub: "owner" });
    return { token, ...((await response.json()) as { deviceId: string }) };
  }
  async function connect(token: string, headers: Record<string, string> = {}, arena = false) {
    const before = ctx.sockets.length;
    const response = await room.fetch(
      new Request(
        arena ? "https://room.internal/api/rooms/arena/id/ws" : "https://room.internal/ws",
        {
          headers: {
            upgrade: "websocket",
            "sec-websocket-protocol": `${arena ? ARENA_PROTOCOL : SUBPROTOCOL}, tok.${token}`,
            ...headers,
          },
        },
      ),
    );
    expect(response.status).toBe(101);
    const socket = ctx.sockets[before] as FakeSocket;
    return socket;
  }
  const send = (ws: FakeSocket, frame: unknown) => room.webSocketMessage(ws, JSON.stringify(frame));
  const revision = (): number =>
    (ctx.db.query("SELECT revision FROM game").get() as { revision: number }).revision;
  return { ctx, room, session, post, create, connect, send, revision, wake, registry };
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

  test("O2: an outage lets a previously authorized device continue for AUTH_OUTAGE_GRACE_MS from its last successful check, then commands PAUSE (retryable) and recover by themselves", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.fail = true;
    await r.send(ws, select(0)); // checked_at = T0: inside the grace
    expect(r.revision()).toBe(1);
    // the failed check did NOT renew checked_at: the grace ends 5 min after T0, not after the last command
    setSystemTime(new Date(T0 + AUTH_OUTAGE_GRACE_MS));
    await r.send(ws, select(1));
    expect(r.revision()).toBe(2); // exactly at the limit still continues
    setSystemTime(new Date(T0 + AUTH_OUTAGE_GRACE_MS + 1));
    await r.send(ws, select(2));
    expect(r.revision()).toBe(2);
    expect(ws.closed).toBeNull(); // paused, not terminal
    expect(ws.frames().at(-1)).toMatchObject({ t: "nack", code: "INTERNAL" });
    r.session.fail = false; // verification returns: the very next command works
    await r.send(ws, select(2));
    expect(r.revision()).toBe(3);
  });

  test("O2: Auth down but library up (`check` answers live+unverified): the unverified answer never renews checked_at, so commands pause 5 min after the last REAL verification; media too; recovers when a verified check returns", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.live.set("S1", { state: "live", sub: "owner", unverified: true });
    setSystemTime(new Date(T0 + 60_000));
    await r.send(ws, select(0)); // inside the grace of the T0 verification
    expect(r.revision()).toBe(1);
    setSystemTime(new Date(T0 + AUTH_OUTAGE_GRACE_MS)); // asking again did not renew it
    await r.send(ws, select(1));
    expect(r.revision()).toBe(2);
    setSystemTime(new Date(T0 + AUTH_OUTAGE_GRACE_MS + 1));
    await r.send(ws, select(2));
    expect(r.revision()).toBe(2);
    expect(ws.closed).toBeNull();
    expect(ws.frames().at(-1)).toMatchObject({ t: "nack", code: "INTERNAL" });
    r.session.live.set("S1", { state: "live", sub: "owner" }); // verification returns
    await r.send(ws, select(2));
    expect(r.revision()).toBe(3);
  });

  test("O2: a KNOWN revoked session is denied at once, grace or not", async () => {
    const r = rig();
    const owner = await r.create();
    const ws = await r.connect(owner.token, principal("owner", "S1"));
    r.session.live.set("S1", { state: "ended" });
    await r.send(ws, select(0));
    expect(r.revision()).toBe(0);
    expect(ws.closed).toBe(CLOSE.sessionRequired);
  });

  test("O2: clock skew: a checked_at in the future beyond 60 s earns no grace", () => {
    expect(withinOutageGrace(T0 + 30_000, T0)).toBe(true);
    expect(withinOutageGrace(T0 + 61_000, T0)).toBe(false);
    expect(withinOutageGrace(T0, T0 + AUTH_OUTAGE_GRACE_MS)).toBe(true);
    expect(withinOutageGrace(T0, T0 + AUTH_OUTAGE_GRACE_MS + 1)).toBe(false);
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

  test("a library blip keeps sending within 5 minutes of the last check, then closes it RETRYABLY (1013, not 4401)", async () => {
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
    expect(opWs.closed).toBe(CLOSE.unavailable);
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

/** A media room, an owner socket bound to S1, a viewer device redeemed from a minted code. */
async function mediaRoom() {
  const r = rig();
  const owner = await r.create("S1", mediaQuiz());
  const ws = await r.connect(owner.token, principal("owner", "S1"));
  await r.send(ws, {
    t: "admin",
    id: crypto.randomUUID(),
    a: { type: "mint", kind: "viewer" },
  });
  const { code } = r.ctx.db.query("SELECT code FROM codes").get() as { code: string };
  const joined = (await (await r.post("/redeem-viewer", {}, JSON.stringify({ code }))).json()) as {
    token: string;
  };
  const auth = async (token: string, name: string) =>
    (await (await r.post("/media-auth", {}, JSON.stringify({ token, name }))).json()) as {
      ownerSub?: string;
      error?: string;
    };
  const command = (c: unknown) =>
    r.send(ws, {
      t: "cmd",
      id: crypto.randomUUID(),
      rev: r.revision(),
      epoch: 1,
      c,
    });
  return { ...r, owner, ws, viewer: joined.token, auth, command };
}

const Q = mediaName("q", 0, 0);
const A = mediaName("a", 0, 0);
const N = mediaName("n", 0, 0);

describe("room media: /media-auth", () => {
  test("a viewer device reads the open question image, the answer image only after reveal, never notes", async () => {
    const m = await mediaRoom();
    expect(await m.auth(m.viewer, Q)).toEqual({ error: "FORBIDDEN" }); // nothing open yet
    await m.command({ type: "select_question", theme: 0, question: 0 });
    expect(await m.auth(m.viewer, Q)).toEqual({ ownerSub: "owner" });
    expect(await m.auth(m.viewer, A)).toEqual({ error: "FORBIDDEN" }); // before reveal
    expect(await m.auth(m.viewer, N)).toEqual({ error: "FORBIDDEN" });
    await m.command({ type: "reveal_answer" });
    expect(await m.auth(m.viewer, A)).toEqual({ ownerSub: "owner" }); // after reveal
    expect(await m.auth(m.viewer, N)).toEqual({ error: "FORBIDDEN" });
    // the privileged device reads the notes image too, answered with the OWNER's sub
    expect(await m.auth(m.owner.token, N)).toEqual({ ownerSub: "owner" });
  });

  test("a malformed token or body, a revoked device and an unknown token read nothing", async () => {
    const m = await mediaRoom();
    await m.command({ type: "select_question", theme: 0, question: 0 });
    for (const body of [{}, { token: "x", name: Q }, { token: m.viewer, name: 7 }, null]) {
      expect(await (await m.post("/media-auth", {}, JSON.stringify(body))).json()).toEqual({
        error: "FORBIDDEN",
      });
    }
    expect(await m.auth("z".repeat(43), Q)).toEqual({ error: "FORBIDDEN" });
    m.room.core.revokeDevice(
      (
        m.ctx.db.query("SELECT device_id FROM devices WHERE role='viewer'").get() as {
          device_id: string;
        }
      ).device_id,
    );
    expect(await m.auth(m.viewer, Q)).toEqual({ error: "FORBIDDEN" });
  });

  test("a privileged device re-proves its session only when the last check is older than 60 s", async () => {
    const m = await mediaRoom();
    m.session.calls.length = 0;
    expect(await m.auth(m.owner.token, Q)).toEqual({ ownerSub: "owner" });
    expect(m.session.calls).toEqual([]); // cached
    m.session.live.delete("S1");
    expect(await m.auth(m.owner.token, Q)).toEqual({ ownerSub: "owner" }); // still within 60 s
    setSystemTime(new Date(T0 + 61_000));
    expect(await m.auth(m.owner.token, Q)).toEqual({ error: "FORBIDDEN" });
    expect(m.session.calls).toEqual([["S1"]]);
    expect(m.ws.closed).toBe(CLOSE.sessionRequired);
    // a viewer needs no session at all
    expect(await m.auth(m.viewer, Q)).toEqual({ error: "FORBIDDEN" }); // (no question open)
  });

  test("a library blip keeps an operator's images for 5 minutes, then refuses", async () => {
    const m = await mediaRoom();
    m.session.fail = true;
    setSystemTime(new Date(T0 + 61_000));
    expect(await m.auth(m.owner.token, Q)).toEqual({ ownerSub: "owner" });
    setSystemTime(new Date(T0 + 6 * 60_000));
    expect(await m.auth(m.owner.token, Q)).toEqual({ error: "INTERNAL" });
  });

  test("an unverified (library-grace) answer keeps images only inside the 5 min grace and never renews it", async () => {
    const m = await mediaRoom();
    m.session.live.set("S1", { state: "live", sub: "owner", unverified: true });
    setSystemTime(new Date(T0 + 61_000));
    expect(await m.auth(m.owner.token, Q)).toEqual({ ownerSub: "owner" });
    setSystemTime(new Date(T0 + 6 * 60_000));
    expect(await m.auth(m.owner.token, Q)).toEqual({ error: "INTERNAL" });
  });

  test("120 reads per device per minute, then 429; the window resets", async () => {
    const m = await mediaRoom();
    await m.command({ type: "select_question", theme: 0, question: 0 });
    for (let i = 0; i < 120; i += 1)
      expect(await m.auth(m.viewer, Q)).toEqual({ ownerSub: "owner" });
    expect(await m.auth(m.viewer, Q)).toEqual({ error: "RATE_LIMITED" });
    // another device is unaffected
    expect(await m.auth(m.owner.token, Q)).toEqual({ ownerSub: "owner" });
    setSystemTime(new Date(T0 + 61_000));
    expect(await m.auth(m.viewer, Q)).toEqual({ ownerSub: "owner" });
  });

  test("the room's lifetime cap (5000) is a DO SQL counter", async () => {
    const m = await mediaRoom();
    await m.command({ type: "select_question", theme: 0, question: 0 });
    expect(await m.auth(m.viewer, Q)).toEqual({ ownerSub: "owner" });
    m.ctx.db.exec("UPDATE media_budget SET gets = 4999");
    expect(await m.auth(m.viewer, Q)).toEqual({ ownerSub: "owner" });
    expect(await m.auth(m.viewer, Q)).toEqual({ error: "RATE_LIMITED" });
  });

  test("closing the room, and its expiry, unpin the media; a text-only room makes no RPC", async () => {
    const m = await mediaRoom();
    await m.send(m.ws, {
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "close" },
    });
    expect(m.session.unpinned).toEqual(["room-1"]);
    expect(await m.auth(m.viewer, Q)).toEqual({ error: "ROOM_CLOSED" });

    const text = rig();
    const owner = await text.create();
    const ws = await text.connect(owner.token, principal("owner", "S1"));
    await text.send(ws, { t: "admin", id: crypto.randomUUID(), a: { type: "close" } });
    expect(text.session.unpinned).toEqual([]);
  });

  test("expiry (alarm past the hard limit) unpins before the room is wiped", async () => {
    const m = await mediaRoom();
    setSystemTime(new Date(T0 + 25 * 3_600_000));
    await m.room.alarm();
    expect(m.session.unpinned).toEqual(["room-1"]);
    expect(m.ctx.db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
  });

  test("an unpin that throws never blocks the close", async () => {
    const m = await mediaRoom();
    m.session.unpinMedia = async () => {
      throw new Error("library down");
    };
    await m.send(m.ws, { t: "admin", id: crypto.randomUUID(), a: { type: "close" } });
    expect(m.room.core.status()).toBe("closed");
  });
});

const tables = (r: ReturnType<typeof rig>) =>
  r.ctx.db.query("SELECT name FROM sqlite_master WHERE type='table'").all();

describe("account removal: /erase (O3)", () => {
  test("closes every socket, unpins, and deletes the quiz, notes and devices at once; a second call is a no-op", async () => {
    const m = await mediaRoom();
    const res = await m.post("/erase", {});
    expect(await res.json()).toEqual({ ok: true });
    expect(m.ws.closed).toBe(CLOSE.closed);
    expect(m.session.unpinned).toEqual(["room-1"]);
    expect(tables(m)).toEqual([]);
    expect(await (await m.post("/erase", {})).json()).toEqual({ ok: true });
    expect(m.session.unpinned).toEqual(["room-1"]); // nothing left to unpin
  });

  test("a failing unpin still deletes the private data (the failure is reported, pins expire / deletePins(sub))", async () => {
    const m = await mediaRoom();
    m.session.unpinMedia = async () => {
      throw new Error("library down");
    };
    expect(await (await m.post("/erase", {})).json()).toEqual({ ok: true, unpinFailed: true });
    expect(m.ws.closed).toBe(CLOSE.closed);
    expect(tables(m)).toEqual([]);
    expect(await (await m.post("/erase", {})).json()).toEqual({ ok: true }); // replay: nothing left
  });
});

async function arenaRig() {
  const r = rig(),
    token = newToken(),
    headers = principal("owner", "S1");
  r.session.live.set("S1", { state: "live", sub: "owner" });
  const quiz = {
    ...markedQuiz(),
    themes: [
      {
        name: "One",
        questions: [{ type: "choice", text: "Pick", options: ["First", "Second"], correct: 0 }],
      },
    ],
  };
  const settings = arenaDefaults("assessment");
  const res = await r.post(
    "/arena-create",
    { ...headers, "x-device-token": token },
    JSON.stringify({ quiz, settings, createKey: "a".repeat(22) }),
  );
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  const join = () => r.post("/arena-join", {}, JSON.stringify({ code }));
  const { token: playerToken } = (await (await join()).json()) as { token: string };
  const owner = await r.connect(token, headers, true);
  const player = await r.connect(playerToken, {}, true);
  const command = (t: string, rev: number, extra: Record<string, unknown> = {}) =>
    r.send(owner, { t: "cmd", rev, epoch: 1, command: { t, id: t, ...extra } });
  const snapshot = () =>
    parseSnapshot((r.ctx.db.query("SELECT json FROM results").get() as { json: string }).json);
  return { ...r, owner, player, token, playerToken, code, join, command, snapshot };
}

/** Make matching SQL writes fail deterministically (all other queries still run). */
function failSql(ctx: FakeCtx, pattern: RegExp): () => void {
  const original = ctx.storage.sql;
  ctx.storage.sql = {
    exec(query: string, ...bindings: SqlValue[]) {
      if (pattern.test(query)) throw new Error("storage failed");
      return original.exec(query, ...bindings);
    },
  } as Sql;
  return () => {
    ctx.storage.sql = original;
  };
}
describe("Arena authority across hibernation", () => {
  test("a failed create retry cannot wipe an active Arena", async () => {
    const r = await arenaRig();
    r.registry.fetch = async () => Response.json(false);
    const replay = await r.post("/arena-create", {
      ...principal("owner", "S1"),
      "x-device-token": r.token,
    });
    expect(await replay.json()).toEqual({ error: "INTERNAL" });
    await r.command("arena_start", 0);
    expect(r.player.frames().at(-1)).toMatchObject({ view: { phase: "open" } });
  });
  test("a mismatched protocol closes before any Board projection or privileged action", async () => {
    const r = await arenaRig();
    const wrong = await r.connect(r.playerToken);
    expect(wrong.closed).toBe(1003);
    expect(wrong.sent).toHaveLength(0);
    for (const path of ["/pair-viewer", "/media-auth", "/redeem-privileged", "/redeem-viewer"]) {
      expect(await (await r.post(path, { "x-device-token": r.playerToken })).json()).toEqual({
        error: "FORBIDDEN",
      });
    }
  });
  test("a mismatch never claims a snapshot and the first valid ack fixes the deletion time", async () => {
    const r = await arenaRig();
    await r.command("arena_end", 0);
    const { snapshot_id: snapshotId, sha256 } = r.ctx.db.query("SELECT * FROM results").get() as {
      snapshot_id: string;
      sha256: string;
    };
    const ack = { t: "results_ack", snapshotId, sha256 };
    await r.send(r.owner, { ...ack, sha256: "bad" });
    expect(r.ctx.alarm).toBe(T0 + LIMITS.hardMs);
    expect(r.ctx.db.query("SELECT claimed_at FROM results").get()).toEqual({ claimed_at: null });
    await r.send(r.owner, ack);
    expect(r.ctx.alarm).toBe(T0 + LIMITS.closeDeleteMs);
    setSystemTime(new Date(T0 + 1000));
    r.wake();
    await r.send(r.owner, ack);
    expect(r.ctx.alarm).toBe(T0 + LIMITS.closeDeleteMs);
    expect(r.owner.frames().at(-1)).toMatchObject({ t: "results_acked", claimedAt: T0 });
  });
  test("pending answer, individual order, replays and countdown survive rebuilding the object", async () => {
    const r = await arenaRig();
    await r.send(r.player, { t: "rename", nick: "PlayerCat", id: "name" });
    await r.command("arena_start", 0);
    await r.send(r.player, { t: "answer", id: "a", r: 1, q: "q000" });
    expect(r.player.frames().at(-1)).toMatchObject({ stored: true });
    const awake = r.wake();
    const resumed = await r.connect(r.playerToken, {}, true);
    expect(resumed.frames()[0]).toMatchObject({
      view: { phase: "open", me: { answer: 1, nick: "PlayerCat" } },
    });
    await r.send(resumed, { t: "rename", nick: "OtherCat", id: "name" });
    expect(resumed.frames().at(-1)).toMatchObject({ t: "renamed", nick: "PlayerCat" });
    await r.command("arena_start", 0);
    expect(r.owner.frames().at(-1)).toMatchObject({ t: "ack", rev: 1 });
    setSystemTime(new Date(T0 + 20501));
    await awake.alarm();
    expect(resumed.frames().at(-1)).toMatchObject({ view: { phase: "reveal", me: { answer: 1 } } });
    await r.command("arena_next", 2);
    expect(r.snapshot().endReason).toBe("completed");
    expect(Object.keys(r.snapshot().answers.q000 ?? {})).toHaveLength(1);
    expect(r.ctx.db.query("SELECT * FROM players").all()).toEqual([]);
    expect(r.ctx.db.query("SELECT * FROM arena").all()).toEqual([]);
    expect(r.ctx.db.query("SELECT quiz_json FROM room").get()).toEqual({ quiz_json: "" });
    expect(r.ctx.alarm).toBe(T0 + 20501 + LIMITS.hardMs);
    r.wake();
    const host = await r.connect(r.token, principal("owner", "S1"), true);
    expect(host.frames()[0]).toMatchObject({
      t: "results_ready",
      snapshotId: r.snapshot().snapshotId,
    });
    await r.post("/erase", {});
    expect(r.room.core.isLive()).toBe(false);
    expect(r.ctx.alarm).toBeNull();
  });
  test.each(["idle", "hard", "close", "host"])(
    "%s expiry retains the snapshot only through the deletion window",
    async (reason) => {
      const r = await arenaRig();
      await r.command("arena_start", 0);
      let end = T0;
      if (reason === "hard") {
        setSystemTime(new Date(T0 + LIMITS.idleMs - 1000));
        await r.command("names_lock", 2, { locked: true });
        setSystemTime(new Date(T0 + LIMITS.hardMs - 2000));
        await r.command("join_lock", 3, { locked: true });
        end = T0 + LIMITS.hardMs;
      } else if (reason === "idle") end += LIMITS.idleMs;
      setSystemTime(new Date(end));
      if (reason === "close") await r.send(r.owner, { t: "close" });
      else if (reason === "host") await r.command("arena_end", 1);
      else await r.wake().alarm();
      expect(r.snapshot().endReason).toBe(reason);
      const deadline = end + (reason === "close" ? LIMITS.closeDeleteMs : LIMITS.hardMs);
      expect(r.ctx.alarm).toBe(deadline);
      setSystemTime(new Date(deadline));
      await r.wake().alarm();
      expect(r.room.core.isLive()).toBe(false);
      expect(r.ctx.alarm).toBeNull();
    },
  );
  test("host credentials require the live session, player kick revokes the resume token", async () => {
    const r = await arenaRig();
    expect((await r.connect(r.token, {}, true)).closed).toBe(4401);
    const { pid } = r.ctx.db.query("SELECT pid FROM players").get() as { pid: string };
    await r.command("join_lock", 0, { locked: true });
    expect(await (await r.join()).json()).toEqual({ error: "locked" });
    await r.command("player_kick", 1, { pid });
    expect(r.player.closed).toBe(4001);
    expect((await r.connect(r.playerToken, {}, true)).closed).toBe(4001);
    r.session.live.clear();
    await r.command("arena_end", 2);
    expect(r.owner.closed).toBe(4401);
    expect(r.ctx.db.query("SELECT * FROM results").all()).toEqual([]);
  });
  test("a repeated join admission key returns the same seat durably; a new key creates another seat", async () => {
    const r = await arenaRig();
    const key = "k".repeat(22);
    const joinWith = async (admissionKey: string) => {
      const response = await r.post(
        "/arena-join",
        {},
        JSON.stringify({ code: r.code, key: admissionKey }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as { token: string; nick: string };
    };
    const one = await joinWith(key);
    const two = await joinWith(key);
    expect(two).toEqual(one);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(2);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM arena_joins").get() as { n: number }).n).toBe(
      1,
    );
    r.wake();
    expect(await joinWith(key)).toEqual(one);
    const other = await joinWith("m".repeat(22));
    expect(other.token).not.toBe(one.token);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(3);
  });

  test("concurrent joins with one invitation and key create one participant seat", async () => {
    const r = await arenaRig();
    const key = "c".repeat(22);
    const request = () => r.post("/arena-join", {}, JSON.stringify({ code: r.code, key }));
    const [a, b] = await Promise.all([request(), request()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const first = (await a.json()) as { token: string; nick: string };
    const second = (await b.json()) as { token: string; nick: string };
    expect(second).toEqual(first);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(2);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM arena_joins").get() as { n: number }).n).toBe(
      1,
    );
  });

  test("client-influenced RTT credit is capped at 25 ms and anomalous pongs are ignored", async () => {
    const r = await arenaRig();
    const pid = (r.ctx.db.query("SELECT pid FROM players").get() as { pid: string }).pid;
    await r.command("arena_start", 0);
    const ping = r.player.sent
      .map((s) => JSON.parse(s) as { t?: string; nonce?: string })
      .find((f) => f.t === "ping");
    if (!ping?.nonce) throw new Error("missing pong nonce");
    setSystemTime(new Date(T0 + 500));
    await r.send(r.player, { t: "pong", nonce: ping.nonce });
    setSystemTime(new Date(T0 + 1000));
    await r.send(r.player, { t: "answer", id: "capped", q: "q000", r: 0 });
    await r.command("arena_end", 1);
    const capped = r.snapshot().answers.q000?.[pid];
    // 1000 ms after start, minus half of the capped 50 ms RTT credit.
    expect(capped?.[1]).toBe(975);

    setSystemTime(new Date(T0));
    const late = await arenaRig();
    const latePid = (late.ctx.db.query("SELECT pid FROM players").get() as { pid: string }).pid;
    await late.command("arena_start", 0);
    const latePing = late.player.sent
      .map((s) => JSON.parse(s) as { t?: string; nonce?: string })
      .find((f) => f.t === "ping");
    if (!latePing?.nonce) throw new Error("missing pong nonce");
    setSystemTime(new Date(T0 + 6000));
    await late.send(late.player, { t: "pong", nonce: latePing.nonce });
    setSystemTime(new Date(T0 + 7000));
    await late.send(late.player, { t: "answer", id: "late", q: "q000", r: 0 });
    await late.command("arena_end", 1);
    expect(late.snapshot().answers.q000?.[latePid]?.[1]).toBe(7000);
  });

  test("auto-response handles raw hb without waking, and hb or a wrong pong nonce grants no RTT credit", async () => {
    const r = await arenaRig();
    expect(r.ctx.autoResponse).toEqual({ request: "hb", response: "hb" });
    const pid = (r.ctx.db.query("SELECT pid FROM players").get() as { pid: string }).pid;
    await r.command("arena_start", 0);
    const ping = r.player.sent
      .map((s) => JSON.parse(s) as { t?: string; nonce?: string })
      .find((f) => f.t === "ping");
    if (!ping?.nonce) throw new Error("missing ping nonce");
    setSystemTime(new Date(T0 + 500));
    await r.room.webSocketMessage(r.player, "hb");
    await r.send(r.player, { t: "pong", nonce: "wrong" });
    setSystemTime(new Date(T0 + 1000));
    await r.send(r.player, { t: "answer", id: "spoof", q: "q000", r: 0 });
    await r.command("arena_end", 1);
    // Raw liveness hb and a wrong nonce never set rtt: no time credit is added.
    expect(r.snapshot().answers.q000?.[pid]?.[1]).toBe(1000);
  });

  test("failed join write throws, leaves no seat, and retries consistently", async () => {
    const r = await arenaRig();
    const key = "f".repeat(22);
    const body = JSON.stringify({ code: r.code, key });
    const restore = failSql(r.ctx, /INSERT INTO players/);
    await expect(r.post("/arena-join", {}, body)).rejects.toThrow("storage failed");
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(1);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM arena_joins").get() as { n: number }).n).toBe(
      0,
    );
    restore();
    const retry = await r.post("/arena-join", {}, body);
    expect(retry.status).toBe(200);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(2);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM arena_joins").get() as { n: number }).n).toBe(
      1,
    );
  });

  test("failed answer write sends no stored ack, leaves no phantom answer, and retry persists once", async () => {
    const r = await arenaRig();
    await r.command("arena_start", 0);
    const pid = (r.ctx.db.query("SELECT pid FROM players").get() as { pid: string }).pid;
    const storedBefore = r.player.sent.filter((s) => JSON.parse(s).stored === true).length;
    const restore = failSql(r.ctx, /INSERT INTO q_pending/);
    await expect(r.send(r.player, { t: "answer", id: "fail", q: "q000", r: 0 })).rejects.toThrow(
      "storage failed",
    );
    expect(r.player.sent.filter((s) => JSON.parse(s).stored === true)).toHaveLength(storedBefore);
    expect(r.ctx.db.query("SELECT q,pid FROM q_pending").all()).toEqual([]);
    restore();
    await r.send(r.player, { t: "answer", id: "retry", q: "q000", r: 0 });
    expect(JSON.parse(r.player.sent.at(-1) ?? "{}")).toMatchObject({ stored: true });
    const pending = r.ctx.db.query("SELECT q,pid FROM q_pending").all() as {
      q: string;
      pid: string;
    }[];
    expect(pending).toEqual([{ q: "q000", pid }]);
    // A replay after the failed write and retry still returns the same stored receipt.
    await r.send(r.player, { t: "answer", id: "replay", q: "q000", r: 0 });
    expect(JSON.parse(r.player.sent.at(-1) ?? "{}")).toMatchObject({ stored: true });
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM q_pending").get() as { n: number }).n).toBe(
      1,
    );
  });

  test("pending rows restore after hibernation, replay after reveal is idempotent, and legacy pending JSON migrates once", async () => {
    const r = await arenaRig();
    await r.command("arena_start", 0);
    const pid = (r.ctx.db.query("SELECT pid FROM players").get() as { pid: string }).pid;
    setSystemTime(new Date(T0 + 1000));
    await r.send(r.player, { t: "answer", id: "a1", q: "q000", r: 0 });
    expect(JSON.parse(r.player.sent.at(-1) ?? "{}")).toMatchObject({ stored: true });
    const pending = r.ctx.db.query("SELECT q,pid,elapsed FROM q_pending").all();
    expect(pending).toEqual([{ q: "q000", pid, elapsed: 1000 }]);

    // Simulate a room created before compact rows: old pending JSON and no q_pending table.
    const saved = r.ctx.db.query("SELECT pid,stored,elapsed FROM q_pending").all() as {
      pid: string;
      stored: number;
      elapsed: number;
    }[];
    r.ctx.db.exec("DROP TABLE q_pending");
    r.ctx.db.exec("ALTER TABLE q_answers ADD COLUMN pending TEXT");
    r.ctx.db
      .query("UPDATE q_answers SET pending=?")
      .run(JSON.stringify(saved.map((row) => [row.pid, [row.stored, row.elapsed]])));

    r.wake();
    const resumed = await r.connect(r.playerToken, {}, true);
    expect(resumed.frames()[0]).toMatchObject({
      view: { phase: "open", me: { stored: true, answer: 0 } },
    });
    expect(r.ctx.db.query("SELECT pending FROM q_answers").get()).toEqual({ pending: "[]" });
    expect(r.ctx.db.query("SELECT COUNT(*) AS n FROM q_pending").get()).toEqual({ n: 1 });

    setSystemTime(new Date(T0 + 1500));
    await r.command("arena_reveal", 1);
    await r.send(resumed, { t: "answer", id: "a2", q: "q000", r: 1 });
    expect(JSON.parse(resumed.sent.at(-1) ?? "{}")).toMatchObject({ stored: true });
    expect(r.ctx.db.query("SELECT COUNT(*) AS n FROM q_pending").get()).toEqual({ n: 1 });
    await r.command("arena_next", 2);
    expect(r.ctx.db.query("SELECT COUNT(*) AS n FROM q_pending").get()).toEqual({ n: 0 });
  });

  test("legacy Arena rooms without preset default to Competition and keep speed scoring", async () => {
    const r = await arenaRig();
    const row = r.ctx.db.query("SELECT state FROM arena").get() as { state: string };
    const state = JSON.parse(row.state) as {
      settings: Record<string, unknown>;
    };
    state.settings = {
      ...state.settings,
      speed: true,
      shuffle: "shared",
      timerDuration: 2,
      readMs: 0,
      showCorrect: true,
      showScore: true,
    };
    delete state.settings.preset;
    r.ctx.db.query("UPDATE arena SET state=?").run(JSON.stringify(state));
    r.wake();
    const owner = await r.connect(r.token, principal("owner", "S1"), true);
    const player = await r.connect(r.playerToken, {}, true);
    expect(player.frames()[0]).toMatchObject({
      t: "state",
      view: { phase: "lobby", preset: "competition" },
    });
    const command = (t: string, rev: number) =>
      r.send(owner, {
        t: "cmd",
        rev,
        epoch: 1,
        command: { t, id: t },
      });
    await command("arena_start", 0);
    const started = JSON.parse(player.sent.at(-1) ?? "{}") as {
      view?: { question?: { options?: string[] } };
    };
    const display = started.view?.question?.options?.indexOf("First") ?? -1;
    expect(display).toBeGreaterThanOrEqual(0);
    setSystemTime(new Date(T0 + 1000));
    await r.send(player, { t: "answer", id: "legacy", q: "q000", r: display });
    expect(JSON.parse(player.sent.at(-1) ?? "{}")).toMatchObject({ stored: true });
    setSystemTime(new Date(T0 + 1500));
    await command("arena_reveal", 1);
    await command("arena_end", 2);
    const snapshot = r.snapshot();
    expect(snapshot.settings.preset).toBe("competition");
    const stored = Object.values(snapshot.answers.q000 ?? {})[0];
    expect(stored).toEqual([0, 1000, 750, true]);
  });

  test("arena create protocol defaults missing preset to Competition and rejects invalid presets", () => {
    const quiz = {
      ...markedQuiz(),
      themes: [
        {
          name: "One",
          questions: [{ type: "choice", text: "Pick", options: ["First", "Second"], correct: 0 }],
        },
      ],
    };
    const legacySettings = { ...arenaDefaults("competition") } as Record<string, unknown>;
    delete legacySettings.preset;
    const parsed = arenaCreateSchema.parse({
      createKey: "a".repeat(22),
      settings: legacySettings,
      quiz,
    });
    expect(parsed.settings.preset).toBe("competition");
    expect(
      arenaCreateSchema.safeParse({
        createKey: "a".repeat(22),
        settings: { ...arenaDefaults("competition"), preset: "exam" },
        quiz,
      }).success,
    ).toBe(false);
    expect(
      arenaCreateSchema.safeParse({
        createKey: "a".repeat(22),
        settings: { ...arenaDefaults("assessment"), speed: true },
        quiz,
      }).success,
    ).toBe(false);
  });

  test("arena create accepts schema-3 quiz, theme and question extras", async () => {
    const quiz = {
      schema: 3,
      title: "Arena extras",
      version: "1",
      meta: { source: "future" },
      themes: [
        {
          name: "One",
          hint: "theme-hint",
          questions: [
            {
              type: "choice",
              text: "Pick",
              options: ["First", "Second"],
              correct: 0,
              extra: { tag: "choice" },
            },
            {
              type: "multi",
              text: "Pick set",
              options: ["A", "B", "C", "D"],
              correct: [0, 2],
              notes: "drop me",
              extra: { tag: "multi" },
            },
          ],
        },
      ],
    };
    const body = {
      createKey: "a".repeat(22),
      settings: arenaDefaults("competition"),
      quiz,
    };
    expect(arenaCreateSchema.safeParse(body).success).toBe(true);
    expect(arenaCreateSchema.safeParse({ ...body, quiz: { ...quiz, schema: 2 } }).success).toBe(
      false,
    );
    const r = rig();
    r.session.live.set("S1", { state: "live", sub: "owner" });
    const token = newToken();
    const res = await r.post(
      "/arena-create",
      { ...principal("owner", "S1"), "x-device-token": token },
      JSON.stringify({ ...body, settings: arenaDefaults("assessment") }),
    );
    expect(res.status).toBe(201);
    const stored = r.ctx.db.query("SELECT quiz_json FROM room").get() as { quiz_json: string };
    const storedQuiz = JSON.parse(stored.quiz_json) as {
      meta?: unknown;
      themes: { hint?: unknown; questions: { notes?: unknown; extra?: unknown }[] }[];
    };
    expect(storedQuiz.meta).toEqual({ source: "future" });
    expect(storedQuiz.themes[0]?.hint).toBe("theme-hint");
    expect(storedQuiz.themes[0]?.questions[0]?.extra).toEqual({ tag: "choice" });
    expect(storedQuiz.themes[0]?.questions[1]?.extra).toEqual({ tag: "multi" });
    expect(storedQuiz.themes[0]?.questions[1]?.notes).toBeUndefined();
  });

  test("failed rename write sends no renamed frame and retry is durable", async () => {
    const r = await arenaRig();
    const restore = failSql(r.ctx, /UPDATE arena SET/);
    await expect(r.send(r.player, { t: "rename", id: "r1", nick: "FailCat" })).rejects.toThrow(
      "storage failed",
    );
    expect(r.player.frames().some((f) => f.t === "renamed")).toBe(false);
    expect(
      (r.ctx.db.query("SELECT state FROM arena").get() as { state: string }).state,
    ).not.toContain("FailCat");
    restore();
    await r.send(r.player, { t: "rename", id: "r1", nick: "FailCat" });
    expect(JSON.parse(r.player.sent.at(-1) ?? "{}")).toMatchObject({
      t: "renamed",
      nick: "FailCat",
    });
    expect((r.ctx.db.query("SELECT state FROM arena").get() as { state: string }).state).toContain(
      "FailCat",
    );
  });

  test("failed finish keeps live state consistent, with no results transition until durable", async () => {
    const r = await arenaRig();
    await r.command("arena_start", 0);
    const restore = failSql(r.ctx, /DELETE FROM arena$/);
    await expect(r.command("arena_end", 1)).rejects.toThrow("storage failed");
    expect(r.ctx.db.query("SELECT * FROM results").all()).toEqual([]);
    expect(r.ctx.db.query("SELECT COUNT(*) AS n FROM arena").get()).toEqual({ n: 1 });
    expect(r.owner.frames().some((f) => f.t === "results_ready")).toBe(false);
    expect(r.owner.closed).toBeNull();
    restore();
    await r.command("arena_end", 1);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM arena").get() as { n: number }).n).toBe(0);
    expect((r.ctx.db.query("SELECT COUNT(*) AS n FROM results").get() as { n: number }).n).toBe(1);
    expect(r.owner.frames().some((f) => f.t === "results_ready")).toBe(true);
  });

  test("escaped and multi-byte chunks reassemble byte-for-byte below 64 KiB", () => {
    const json = JSON.stringify({ data: '☀️🔖\n\\"'.repeat(25000) });
    const frames = resultFrames("a".repeat(32), json, "digest");
    expect(frames.every((frame) => new TextEncoder().encode(frame).length <= 65536)).toBe(true);
    expect(
      frames
        .slice(1)
        .map((frame) => JSON.parse(frame).data)
        .join(""),
    ).toBe(json);
  });
});
