import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Env, Namespace } from "./env";
import { RegistryCore } from "./registry-core";
import { testEnv } from "./test-sql";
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
      SESSION: { resolve: () => Promise.reject(new Error("down")), check: async () => ({}) },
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
      },
    });
    const r = await app.request("/api/rooms/mine", { headers: COOKIE }, denied.env());
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "PREVIEW_ONLY" });
    const down = bff({
      SESSION: {
        resolve: () => Promise.reject(new Error("down")),
        check: async () => ({}),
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

  test("ROOMS_PAUSED=1 stops creation only", async () => {
    const t = bff({ ROOMS_PAUSED: "1" });
    const r = await create(t, KEY);
    expect(r.status).toBe(503);
    expect((await app.request("/api/rooms/mine", { headers: COOKIE }, t.env())).status).toBe(200);
  });
});
