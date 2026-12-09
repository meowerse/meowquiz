import { describe, expect, test } from "bun:test";
import type { Env, Namespace } from "./env";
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
