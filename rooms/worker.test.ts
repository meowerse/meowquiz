import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Env, Namespace } from "./env";
import { RegistryCore } from "./registry-core";
import { NO_MEDIA, testEnv } from "./test-sql";
import { markedQuiz, mediaName, mediaQuiz } from "./test-fixtures";
import { LIMITS } from "./protocol";
import { ARENA_PROTOCOL, ARENA_API } from "../src/contracts/arena-transport";
import { arenaDefaults } from "../src/core/arena";
import { app } from "./worker";

/** Bindings that fail the test if touched: every assertion below must be decided before any DO. */
const untouchable: Namespace = {
  idFromName: () => {
    throw new Error("registry touched");
  },
  idFromString: () => {
    throw new Error("room touched");
  },
  newUniqueId: () => {
    throw new Error("room created");
  },
  get: () => {
    throw new Error("stub touched");
  },
};

function env(overrides: Partial<Env>): Env {
  return { ROOM: untouchable, REGISTRY: untouchable, ...overrides };
}

const ROUTES: [string, string][] = [
  ["POST", "/api/rooms"],
  ["GET", "/api/rooms/mine"],
  ["POST", "/api/rooms/abc/devices"],
  ["POST", "/api/rooms/abc/operators/self"],
  ["POST", "/api/join"],
  ["POST", "/api/join/privileged"],
  ["POST", "/api/pairings"],
  ["GET", "/api/pairings/ABCDEF"],
  ["POST", "/api/pairings/claim"],
  ["GET", "/api/rooms/abc/ws"],
  ["GET", "/api/debug/rooms/abc"],
  ["GET", "/nope"],
];

describe("scenario 20: fail-closed identity", () => {
  const unsafe: Partial<Env>[] = [
    { ENVIRONMENT: "production", ROOM_AUTH: "synthetic" },
    { ENVIRONMENT: "staging", ROOM_AUTH: "synthetic" },
    { ENVIRONMENT: "preview", ROOM_AUTH: "synthetic" },
    { ROOM_AUTH: "synthetic" },
    { ENVIRONMENT: "test" },
    { ENVIRONMENT: "dev", ROOM_AUTH: "sdk" },
    {},
  ];

  test("every route answers 503 unless the environment is dev/test AND auth is synthetic", async () => {
    for (const e of unsafe) {
      for (const [method, path] of ROUTES) {
        const response = await app.request(
          path,
          { method, headers: { authorization: "Bearer synthetic:alice" } },
          env(e),
        );
        expect([method, path, e, response.status]).toEqual([method, path, e, 503]);
      }
    }
  });

  test("a missing or malformed principal is 401 on create, privileged redeem, pairing claim and recovery", async () => {
    const e = env({ ENVIRONMENT: "test", ROOM_AUTH: "synthetic" });
    for (const headers of [
      {},
      { authorization: "Bearer nope" },
      { authorization: "Bearer synthetic:UPPER CASE" },
    ]) {
      for (const [method, path] of [
        ["POST", "/api/rooms"],
        ["POST", "/api/join/privileged"],
        ["POST", "/api/pairings/claim"],
        ["POST", "/api/rooms/abc/devices"],
        ["POST", "/api/rooms/abc/operators/self"],
        ["GET", "/api/rooms/mine"],
      ] as const) {
        const response = await app.request(
          path,
          { method, headers, body: method === "POST" ? "{}" : null },
          e,
        );
        expect([path, response.status]).toEqual([path, 401]);
      }
    }
  });

  test("the debug route exists only in ENVIRONMENT=test", async () => {
    const response = await app.request(
      "/api/debug/rooms/abc",
      {},
      env({ ENVIRONMENT: "dev", ROOM_AUTH: "synthetic" }),
    );
    expect(response.status).toBe(404);
  });

  test("the WebSocket route demands the versioned subprotocol before touching a room", async () => {
    const e = env({ ENVIRONMENT: "test", ROOM_AUTH: "synthetic" });
    const wrong = await app.request(
      "/api/rooms/abc/ws",
      { headers: { upgrade: "websocket", "sec-websocket-protocol": "meowquiz.room.v0" } },
      e,
    );
    expect(wrong.status).toBe(426);
    const noToken = await app.request(
      "/api/rooms/abc/ws",
      { headers: { upgrade: "websocket", "sec-websocket-protocol": "meowquiz.room.v1" } },
      e,
    );
    expect(noToken.status).toBe(401);
  });

  test("an oversize body is refused as TOO_LARGE before any room exists (streamed, no Content-Length)", async () => {
    const calls: string[] = [];
    const registry: Namespace = {
      idFromName: () => "reg",
      idFromString: () => "x",
      newUniqueId: () => {
        calls.push("create");
        return { toString: () => "id" };
      },
      get: () => ({
        fetch: () => Promise.resolve(Response.json({ ok: true })),
      }),
    };
    const big = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(200 * 1024));
        controller.enqueue(new Uint8Array(100 * 1024));
        controller.close();
      },
    });
    const response = await app.request(
      "/api/rooms",
      {
        method: "POST",
        headers: { authorization: "Bearer synthetic:alice" },
        body: big,
        duplex: "half",
      } as RequestInit,
      env({ ENVIRONMENT: "test", ROOM_AUTH: "synthetic", ROOM: registry, REGISTRY: registry }),
    );
    expect(response.status).toBe(413);
    expect(calls).toEqual([]);
  });
});

// ---- bff mode: cookie principal, header hygiene, create contract -------------------------------

const ORIGIN = "https://app.test";
const COOKIE = { cookie: "__Host-mq_sid=abc" };

interface Seen {
  /** The Room Durable Object id the request was sent to. */
  room: string;
  url: string;
  headers: Headers;
}

/** Real Registry core over bun:sqlite, a recording Room namespace and a fake SESSION. */
function bff(over: Partial<Env> = {}) {
  const db = new Database(":memory:");
  const clock = { now: 1_000_000 };
  const core = new RegistryCore(testEnv(db, clock));
  const seen: Seen[] = [];
  let next = 0;
  const registry: Namespace = {
    idFromName: () => "reg",
    idFromString: () => "x",
    newUniqueId: () => ({ toString: () => "x" }),
    get: () => ({
      fetch: async (_input, init) => {
        const { m, a } = JSON.parse(String(init?.body)) as { m: string; a: unknown[] };
        const method = (core as unknown as Record<string, (...x: unknown[]) => unknown>)[m];
        return Response.json(method?.apply(core, a) ?? null);
      },
    }),
  };
  const room: Namespace = {
    idFromName: () => "room",
    idFromString: (id) => id,
    newUniqueId: () => ({ toString: () => `room-${(next += 1)}` }),
    get: (id) => ({
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        seen.push({ room: String(id), url: request.url, headers: request.headers });
        return Response.json({ deviceId: "dev", token: "tok", roomId: "r" }, { status: 201 });
      },
    }),
  };
  const session = {
    resolve: async () => ({
      ok: true as const,
      sub: "acct_a",
      authTime: 1_800_000_000,
      createdAt: 1,
      sref: "sref_real",
    }),
    check: async () => ({}),
    ...NO_MEDIA,
  };
  const mkEnv = (): Env => ({
    ROOM: room,
    REGISTRY: registry,
    ENVIRONMENT: "production",
    ROOM_AUTH: "bff",
    ALLOWED_ORIGINS: ORIGIN,
    SESSION: session,
    ...over,
  });
  return { seen, env: mkEnv, core };
}

const upgrade = (headers: Record<string, string>) => ({
  headers: {
    upgrade: "websocket",
    "sec-websocket-protocol": `meowquiz.room.v1, tok.${"a".repeat(43)}`,
    ...headers,
  },
});

describe("cookie WebSocket upgrade", () => {
  test("an exact Origin forwards ONLY the resolved principal; forged x-room-* and the cookie are stripped", async () => {
    const t = bff();
    const response = await app.request(
      "/api/rooms/abc/ws",
      upgrade({
        ...COOKIE,
        origin: ORIGIN,
        "x-room-sub": "victim",
        "x-room-sref": "forged",
        "x-room-auth-time": "999",
        "x-room-extra": "1",
        authorization: "Bearer x",
      }),
      t.env(),
    );
    expect(response.status).toBe(201);
    const h = t.seen[0]?.headers;
    expect(h?.get("x-room-sub")).toBe("acct_a");
    expect(h?.get("x-room-sref")).toBe("sref_real");
    expect(h?.get("x-room-auth-time")).toBe("1800000000");
    expect(h?.get("x-room-extra")).toBeNull();
    expect(h?.get("cookie")).toBeNull();
    expect(h?.get("authorization")).toBeNull();
  });

  test("an absent Origin is not a principal: nothing privileged is forwarded, even with forged headers", async () => {
    const t = bff();
    await app.request(
      "/api/rooms/abc/ws",
      upgrade({ ...COOKIE, "x-room-sub": "victim", "x-room-sref": "forged" }),
      t.env(),
    );
    const h = t.seen[0]?.headers;
    expect(h?.get("x-room-sub")).toBeNull();
    expect(h?.get("x-room-sref")).toBeNull();
  });

  test("a foreign or same-site Origin is refused before any room is touched", async () => {
    const t = bff();
    for (const origin of ["https://evil.test", "https://x.alxnko.dev"]) {
      const response = await app.request(
        "/api/rooms/abc/ws",
        upgrade({ ...COOKIE, origin }),
        t.env(),
      );
      expect(response.status).toBe(403);
    }
    expect(t.seen).toEqual([]);
  });

  test("a preview-denied session is simply no principal on the socket (viewers are unaffected)", async () => {
    const t = bff({
      SESSION: {
        resolve: async () => ({ ok: false as const, reason: "preview" as const }),
        check: async () => ({}),
        ...NO_MEDIA,
      },
    });
    const response = await app.request(
      "/api/rooms/abc/ws",
      upgrade({ ...COOKIE, origin: ORIGIN }),
      t.env(),
    );
    expect(response.status).toBe(201);
    expect(t.seen[0]?.headers.get("x-room-sub")).toBeNull();
  });
});

describe("library down at upgrade", () => {
  test("the socket still reaches the Room with no principal and an explicit marker; a client cannot forge the marker", async () => {
    const t = bff({
      SESSION: {
        resolve: () => Promise.reject(new Error("down")),
        check: async () => ({}),
        ...NO_MEDIA,
      },
    });
    const response = await app.request(
      "/api/rooms/abc/ws",
      upgrade({ ...COOKIE, origin: ORIGIN }),
      t.env(),
    );
    expect(response.status).toBe(201);
    expect(t.seen[0]?.headers.get("x-room-sub")).toBeNull();
    expect(t.seen[0]?.headers.get("x-room-auth")).toBe("unavailable");
    // a healthy library: a forged marker from the client never reaches the Room
    const healthy = bff();
    await app.request(
      "/api/rooms/abc/ws",
      upgrade({ ...COOKIE, origin: ORIGIN, "x-room-auth": "unavailable" }),
      healthy.env(),
    );
    expect(healthy.seen[0]?.headers.get("x-room-auth")).toBeNull();
  });
});

describe("preview gate on HTTP", () => {
  test("rooms map `preview` to 403 PREVIEW_ONLY and an unreachable library to 503", async () => {
    const denied = bff({
      SESSION: {
        resolve: async () => ({ ok: false as const, reason: "preview" as const }),
        check: async () => ({}),
        ...NO_MEDIA,
      },
    });
    const r = await app.request("/api/rooms/mine", { headers: COOKIE }, denied.env());
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "PREVIEW_ONLY" });
    const down = bff({
      SESSION: {
        resolve: () => Promise.reject(new Error("down")),
        check: async () => ({}),
        ...NO_MEDIA,
      },
    });
    expect((await app.request("/api/rooms/mine", { headers: COOKIE }, down.env())).status).toBe(
      503,
    );
  });
});

describe("create contract", () => {
  const KEY = "k".repeat(22);
  const TOKEN = "t".repeat(43);
  const create = (t: ReturnType<typeof bff>, key: string | null, token = TOKEN, body = {}) =>
    app.request(
      "/api/rooms",
      {
        method: "POST",
        headers: { ...COOKIE, origin: ORIGIN, "x-mq-csrf": "1", "x-device-token": token },
        body: JSON.stringify({ quiz: {}, ...(key ? { createKey: key } : {}), ...body }),
      },
      t.env(),
    );

  test("needs createKey and an owner device token", async () => {
    const t = bff();
    expect((await create(t, null)).status).toBe(400);
    expect((await create(t, "short")).status).toBe(400);
    expect((await create(t, KEY, "bad")).status).toBe(400);
    expect(t.seen).toEqual([]);
  });

  test("the same key and token reach the SAME room (a lost ack is safe); another token is CONFLICT", async () => {
    const t = bff();
    expect((await create(t, KEY)).status).toBe(201);
    expect((await create(t, KEY)).status).toBe(201);
    expect(t.seen[0]?.room).toBe(t.seen[1]?.room); // the same Room is addressed
    expect(t.seen[0]?.headers.get("x-device-token")).toBe(TOKEN);
    expect(t.core.owned("acct_a")).toHaveLength(1);
    expect((await create(t, "z".repeat(22))).status).toBe(201);
    expect(t.seen[2]?.room).not.toBe(t.seen[0]?.room); // a new key is a new Room
    const conflict = await create(t, KEY, "u".repeat(43));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "CONFLICT" });
  });

  test("at most 2 active rooms per account; pending claims count; a closed room frees the slot", async () => {
    const t = bff();
    expect((await create(t, "a".repeat(22))).status).toBe(201);
    expect((await create(t, "b".repeat(22))).status).toBe(201);
    const third = await create(t, "c".repeat(22));
    expect(third.status).toBe(409);
    expect(await third.json()).toEqual({ error: "ROOM_LIMIT" });
    // an owned room closes (registry closeRoom): a new key now passes
    t.core.closeRoom(t.core.owned("acct_a")[0] ?? "");
    expect((await create(t, "c".repeat(22))).status).toBe(201);
  });

  test("a claim that never became a room still counts (two keys cannot both pass), and a refused create frees it", async () => {
    let refuse = true;
    const t = bff();
    const bound = t.env();
    const stubGet = bound.ROOM.get;
    bound.ROOM.get = ((id: never) => {
      const stub = stubGet(id);
      return {
        fetch: async (...a: Parameters<typeof stub.fetch>) =>
          refuse ? Response.json({ error: "QUIZ_INVALID" }) : stub.fetch(...a),
      };
    }) as typeof bound.ROOM.get;
    const call = (key: string) =>
      app.request(
        "/api/rooms",
        {
          method: "POST",
          headers: { ...COOKIE, origin: ORIGIN, "x-mq-csrf": "1", "x-device-token": TOKEN },
          body: JSON.stringify({ quiz: {}, createKey: key }),
        },
        bound,
      );
    // two refused creates leave no pending claim behind
    expect((await call("a".repeat(22))).status).toBe(422);
    expect((await call("b".repeat(22))).status).toBe(422);
    refuse = false;
    expect((await call("c".repeat(22))).status).toBe(201);
    // pending claims directly in the registry count toward the limit
    t.core.claimCreate("acct_a", "p".repeat(22), "h", "room-x");
    expect((await call("d".repeat(22))).status).toBe(409);
  });

  test("N1: the create route stores the session's createdAt; a create that raced a revoke job is swept and answers 404, a newer session's is kept", async () => {
    for (const [sessionCreatedAt, status] of [
      [1, 404], // session created before revokedBefore (500_000): swept although registered at 1_000_000
      [900_000, 201],
    ] as const) {
      const ref: { core?: RegistryCore } = {};
      const urls: string[] = [];
      let fired = false;
      const t = bff({
        ROOM: {
          idFromName: () => "room",
          idFromString: (id) => id,
          newUniqueId: () => ({ toString: () => "room-n1" }),
          get: () => ({
            fetch: async (input) => {
              urls.push(String(input));
              // the revoke job appears AFTER this create passed the identity gate
              if (!fired) ref.core?.lifecycleEnqueue("acct_a", "revoke", 500_000);
              fired = true;
              return Response.json({ deviceId: "d", token: "t", roomId: "r" }, { status: 201 });
            },
          }),
        },
        SESSION: {
          resolve: async () => ({
            ok: true as const,
            sub: "acct_a",
            authTime: 1_800_000_000,
            createdAt: sessionCreatedAt,
            sref: "sref_real",
          }),
          check: async () => ({}),
          ...NO_MEDIA,
        },
      });
      ref.core = t.core;
      const r = await create(t, KEY);
      expect(r.status).toBe(status);
      expect(urls.some((u) => u.endsWith("/erase"))).toBe(status === 404);
    }
  });

  test("ROOMS_PAUSED=1 stops creation only", async () => {
    const t = bff({ ROOMS_PAUSED: "1" });
    const r = await create(t, KEY);
    expect(r.status).toBe(503);
    expect((await app.request("/api/rooms/mine", { headers: COOKIE }, t.env())).status).toBe(200);
  });
});

// ---- room media: create-time pins and the device-scoped read ------------------------------------

type Pin = { sub: string; roomId: string; names: string[]; until: number };

/** A recording SESSION: `pin` decides the pin answer, `media` the bytes of the owner's pool. */
function mediaSession(
  pin: (p: Pin) => Awaited<ReturnType<NonNullable<Env["SESSION"]>["pinMedia"]>> = () => ({
    ok: true,
  }),
  media: (
    sub: string,
    name: string,
  ) => ReturnType<NonNullable<Env["SESSION"]>["readMedia"]> = async () => null,
) {
  const pins: Pin[] = [];
  const unpinned: string[] = [];
  const reads: [string, string][] = [];
  const session: NonNullable<Env["SESSION"]> = {
    resolve: async () => ({
      ok: true as const,
      sub: "acct_a",
      authTime: 1_800_000_000,
      createdAt: 1,
      sref: "sref_real",
    }),
    check: async () => ({}),
    pinMedia: async (sub, roomId, names, until) => {
      const p = { sub, roomId, names, until };
      pins.push(p);
      return pin(p);
    },
    unpinMedia: async (roomId) => void unpinned.push(roomId),
    readMedia: async (sub, name) => {
      reads.push([sub, name]);
      return media(sub, name);
    },
  };
  return { session, pins, unpinned, reads };
}

/** Replaces what the Room answers; records the path and the JSON body of every call. */
function withRoom(bound: Env, reply: (path: string, body: string) => Response) {
  const calls: { path: string; body: string; headers: Headers }[] = [];
  bound.ROOM.get = (() => {
    return {
      fetch: async (input: Request | string, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const body = await request.clone().text();
        const path = new URL(request.url).pathname;
        calls.push({ path, body, headers: request.headers });
        return reply(path, body);
      },
    };
  }) as typeof bound.ROOM.get;
  return calls;
}

describe("room create with media", () => {
  const KEY = "k".repeat(22);
  const TOKEN = "t".repeat(43);
  const post = (bound: Env, quiz: unknown, key = KEY) =>
    app.request(
      "/api/rooms",
      {
        method: "POST",
        headers: { ...COOKIE, origin: ORIGIN, "x-mq-csrf": "1", "x-device-token": TOKEN },
        body: JSON.stringify({ quiz, createKey: key }),
      },
      bound,
    );

  test("a text-only quiz makes no pin RPC at all", async () => {
    const m = mediaSession();
    const t = bff({ SESSION: m.session });
    expect((await post(t.env(), markedQuiz())).status).toBe(201);
    expect(m.pins).toEqual([]);
  });

  test("a media quiz pins its names (notes included) for the room's whole life BEFORE the Room is created", async () => {
    const m = mediaSession();
    const t = bff({ SESSION: m.session });
    const before = Date.now();
    expect((await post(t.env(), mediaQuiz())).status).toBe(201);
    const [pin] = m.pins;
    expect(pin?.sub).toBe("acct_a");
    expect(pin?.roomId).toBe("room-1");
    expect(pin?.names).toContain(mediaName("n", 0, 0));
    expect(pin?.names).toHaveLength(45);
    expect(pin?.until).toBeGreaterThanOrEqual(before + LIMITS.hardMs + LIMITS.closeDeleteMs);
    expect(pin?.until).toBeLessThanOrEqual(Date.now() + LIMITS.hardMs + LIMITS.closeDeleteMs);
    expect(t.seen).toHaveLength(1); // the Room was created after the pin
  });

  test("MEDIA_MISSING is a 409 with the names; the slot is kept, a retry with the same key reaches the SAME room", async () => {
    let missing = true;
    const m = mediaSession((p) =>
      missing ? { ok: false, code: "MEDIA_MISSING", missing: [p.names[0] ?? ""] } : { ok: true },
    );
    const t = bff({ SESSION: m.session });
    const first = await post(t.env(), mediaQuiz());
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({
      error: "MEDIA_MISSING",
      missing: [m.pins[0]?.names[0]],
    });
    expect(t.seen).toEqual([]); // no Room yet
    expect(t.core.owned("acct_a")).toEqual([]);
    missing = false; // the client uploaded the media
    expect((await post(t.env(), mediaQuiz())).status).toBe(201);
    expect(m.pins[1]?.roomId).toBe(m.pins[0]?.roomId); // same claim, same room id
    expect(t.seen[0]?.room).toBe(m.pins[0]?.roomId);
  });

  test("a library name that is not a MediaName, or more than 64 refs, is 422 before any claim or pin", async () => {
    const m = mediaSession();
    const t = bff({ SESSION: m.session });
    const legacy = markedQuiz();
    const q = legacy.themes[0]?.questions[0];
    if (q) q.text = "look [[img:cat.webp]]";
    const r = await post(t.env(), legacy);
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ error: "QUIZ_INVALID" });
    const many = markedQuiz();
    const q2 = many.themes[0]?.questions[0];
    if (q2)
      q2.text = Array.from(
        { length: 65 },
        (_, i) => `[[img:${i.toString(16).padStart(24, "0")}.png]]`,
      ).join(" ");
    expect((await post(t.env(), many, "m".repeat(22))).status).toBe(422);
    expect(m.pins).toEqual([]);
    expect(t.seen).toEqual([]);
    // no claim was made: the account still has both room slots
    expect((await post(t.env(), markedQuiz(), "a".repeat(22))).status).toBe(201);
    expect((await post(t.env(), markedQuiz(), "b".repeat(22))).status).toBe(201);
  });

  test("the library unreachable at pin time is a retryable 503 and no Room exists; an erased account is 403", async () => {
    const down = mediaSession(() => {
      throw new Error("down");
    });
    const t = bff({ SESSION: down.session });
    const r = await post(t.env(), mediaQuiz());
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "AUTH_UNAVAILABLE" });
    expect(t.seen).toEqual([]);
    const gone = mediaSession(() => ({ ok: false, code: "GONE" }));
    expect((await post(bff({ SESSION: gone.session }).env(), mediaQuiz())).status).toBe(403);
  });

  test("failure after the pin: a definitive Room refusal unpins and frees the slot", async () => {
    const m = mediaSession();
    const t = bff({ SESSION: m.session });
    const bound = t.env();
    withRoom(bound, () => Response.json({ error: "QUIZ_INVALID" }));
    expect((await post(bound, mediaQuiz())).status).toBe(422);
    expect(m.unpinned).toEqual([m.pins[0]?.roomId ?? "?"]);
    expect(t.core.owned("acct_a")).toEqual([]);
  });
});

describe("GET /api/rooms/:id/media/:name", () => {
  const TOKEN = "d".repeat(43);
  const NAME = mediaName("q", 0, 0);
  const bytes = new Uint8Array([1, 2, 3]);
  const get = (
    bound: Env,
    headers: Record<string, string> = { "x-device-token": TOKEN },
    name = NAME,
  ) => app.request(`/api/rooms/room-1/media/${name}`, { headers }, bound);
  const setup = (
    reply: Response | (() => Response),
    media = mediaSession(undefined, async () => ({
      body: new Blob([bytes]).stream(),
      type: "image/webp",
      bytes: bytes.length,
    })),
  ) => {
    const t = bff({ SESSION: media.session });
    const bound = t.env();
    const calls = withRoom(bound, () => (typeof reply === "function" ? reply() : reply.clone()));
    return { bound, calls, media, t };
  };

  test("the Room decides; the bytes come from the OWNER's pool with private headers and no bucket URL", async () => {
    const { bound, calls, media } = setup(Response.json({ ownerSub: "owner_x" }));
    const r = await get(bound);
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes);
    expect(r.headers.get("content-type")).toBe("image/webp");
    expect(r.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(r.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    // the owner sub is the Room's answer, never anything the client sent
    expect(media.reads).toEqual([["owner_x", NAME]]);
    expect(calls[0]?.path).toBe("/media-auth");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ token: TOKEN, name: NAME });
    // no account identity travels with a device read
    expect(calls[0]?.headers.get("x-room-sub")).toBeNull();
    expect(JSON.stringify([...r.headers])).not.toMatch(/r2|bucket|cloudflarestorage/i);
  });

  test("a refusal by the Room is a 403 (429 for the rate cap) and the pool is never read", async () => {
    const denied = setup(Response.json({ error: "FORBIDDEN" }));
    expect((await get(denied.bound)).status).toBe(403);
    expect(denied.media.reads).toEqual([]);
    const limited = setup(Response.json({ error: "RATE_LIMITED" }));
    expect((await get(limited.bound)).status).toBe(429);
    const closed = setup(Response.json({ error: "ROOM_CLOSED" }));
    expect((await get(closed.bound)).status).toBe(404);
    expect(limited.media.reads).toEqual([]);
  });

  test("a missing or malformed token or name never reaches the Room", async () => {
    const { bound, calls, media } = setup(Response.json({ ownerSub: "owner_x" }));
    expect((await get(bound, {})).status).toBe(403);
    expect((await get(bound, { "x-device-token": "short" })).status).toBe(403);
    expect((await get(bound, { "x-device-token": TOKEN }, "..%2Fetc.png")).status).toBe(403);
    expect((await get(bound, { "x-device-token": TOKEN }, "cat.webp")).status).toBe(403);
    expect(calls).toEqual([]);
    expect(media.reads).toEqual([]);
  });

  test("the object missing from the pool is 404; the library unreachable is a retryable 503", async () => {
    const gone = setup(
      Response.json({ ownerSub: "owner_x" }),
      mediaSession(undefined, async () => null),
    );
    expect((await get(gone.bound)).status).toBe(404);
    const down = setup(
      Response.json({ ownerSub: "owner_x" }),
      mediaSession(undefined, async () => {
        throw new Error("down");
      }),
    );
    expect((await get(down.bound)).status).toBe(503);
  });
});

describe("Arena edge boundary", () => {
  test("cookie, exact origin, CSRF and creation flag are required before admission", async () => {
    const t = bff({ ARENA_ENABLED: "1" });
    const headers = {
      ...COOKIE,
      origin: ORIGIN,
      "x-mq-csrf": "1",
      "x-device-token": "a".repeat(43),
    };
    const quiz = {
      ...markedQuiz(),
      themes: [
        {
          name: "A",
          questions: [{ type: "choice", text: "Question", options: ["A", "B"], correct: 1 }],
        },
      ],
    };
    const body = JSON.stringify({
      createKey: "k".repeat(22),
      settings: arenaDefaults("competition"),
      quiz,
    });
    const init = { method: "POST", headers, body };
    expect((await app.request(ARENA_API, init, bff().env())).status).toBe(503);
    for (const missing of ["cookie", "origin", "x-mq-csrf"]) {
      const h = new Headers(headers);
      h.delete(missing);
      expect((await app.request(ARENA_API, { ...init, headers: h }, t.env())).status).toBe(401);
    }
    expect(
      (
        await app.request(
          ARENA_API,
          { ...init, body: body.replace("Question", "[[img:private.webp|m]]") },
          t.env(),
        )
      ).status,
    ).toBe(422);
    expect(t.seen).toHaveLength(0);
    expect((await app.request(ARENA_API, init, t.env())).status).toBe(201);
    expect(t.seen[0]?.url).toBe("https://room.internal/arena-create");
    expect(t.seen[0]?.headers.get("cookie")).toBeNull();
  });
  test("v2 upgrades strip caller identity and carry credentials outside URLs", async () => {
    const t = bff();
    const path = ARENA_API + "/abc/ws";
    const token = "t".repeat(43);
    const req = upgrade({
      ...COOKIE,
      origin: ORIGIN,
      "x-room-sub": "forged",
      "x-room-auth": "unavailable",
      "sec-websocket-protocol": ARENA_PROTOCOL + ", tok." + token,
    });
    expect((await app.request(path, req, t.env())).status).toBe(201);
    const seen = t.seen[0];
    expect(seen?.url).not.toContain(token);
    expect(seen?.headers.get("x-room-sub")).toBe("acct_a");
    expect(seen?.headers.get("x-room-auth")).toBeNull();
    expect(seen?.headers.get("cookie")).toBeNull();
    expect((await app.request(path, upgrade({}), t.env())).status).toBe(426);
  });
});
