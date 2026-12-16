import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  admitPlayer,
  createArena,
  enterArena,
  readSeat,
  rememberSeat,
  SeatStorageError,
  type Seat,
} from "./arena-client";
import type { ArenaCreate } from "../contracts/arena-transport";
import { ApiError } from "../sync/connected/api";
import type { AuthSession } from "../sync/connected/session";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => void data.delete(key),
    setItem: (key, value) => void data.set(key, String(value)),
  };
}

const previousFetch = globalThis.fetch;
const globals = globalThis as unknown as {
  localStorage?: Storage;
  sessionStorage?: Storage;
  fetch: typeof fetch;
};
const localStorageMock = memoryStorage();
const sessionStorageMock = memoryStorage();
globals.localStorage = localStorageMock;
globals.sessionStorage = sessionStorageMock;

beforeEach(() => {
  localStorageMock.clear();
  sessionStorageMock.clear();
});
afterAll(() => {
  globals.fetch = previousFetch;
});

const CODE = "ABCDEFGH";
const TOKEN = "a".repeat(43);
const joined = (token = TOKEN) =>
  Response.json({ roomId: "room-1", token, expiresAt: Date.now() + 60_000 });

describe("Arena player admission", () => {
  for (const [label, failure] of [
    ["network loss", () => Promise.reject(new TypeError("network"))],
    ["5xx", () => Promise.resolve(Response.json({ error: "INTERNAL" }, { status: 500 }))],
  ] as const) {
    test(`${label} keeps the reservation and retries the same admission key`, async () => {
      const bodies: { code: string; key?: string }[] = [];
      let attempt = 0;
      globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as { code: string; key?: string });
        attempt += 1;
        if (attempt === 1) return failure();
        return joined();
      }) as unknown as typeof fetch;
      await expect(admitPlayer(CODE)).rejects.toThrow();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
      const reserved = JSON.parse(localStorageMock.getItem("mq:arena:join:" + CODE) ?? "null") as {
        retry?: boolean;
        admissionKey?: string;
      };
      expect(reserved).toMatchObject({ retry: true, admissionKey: bodies[0]?.key });
      const seat = await admitPlayer(CODE);
      expect(seat).toMatchObject({ roomId: "room-1", token: TOKEN });
      expect(bodies).toHaveLength(2);
      expect(bodies[1]?.key).toBe(bodies[0]?.key);
    });
  }

  test("a definitive 4xx releases the reservation and a new attempt uses a new key", async () => {
    const bodies: { key?: string }[] = [];
    let attempt = 0;
    globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { key?: string });
      attempt += 1;
      if (attempt === 1) return Response.json({ error: "CODE_INVALID" }, { status: 400 });
      return joined();
    }) as unknown as typeof fetch;
    await expect(admitPlayer(CODE)).rejects.toBeInstanceOf(ApiError);
    expect(localStorageMock.getItem("mq:arena:join:" + CODE)).toBeNull();
    await admitPlayer(CODE);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.key).not.toBe(bodies[0]?.key);
  });

  test("storage failure after a successful admission leaves a non-retryable reservation", async () => {
    const code = "BCDEFGHJ";
    let calls = 0;
    globals.fetch = (async () => {
      calls += 1;
      return joined();
    }) as unknown as typeof fetch;
    const originalSet = localStorageMock.setItem.bind(localStorageMock);
    localStorageMock.setItem = (key, value) => {
      if (key.startsWith("mq:arena:join:") && JSON.parse(String(value)).token)
        throw new DOMException("full", "QuotaExceededError");
      originalSet(key, value);
    };
    try {
      await expect(admitPlayer(code)).rejects.toBeInstanceOf(SeatStorageError);
      await expect(admitPlayer(code)).rejects.toBeInstanceOf(SeatStorageError);
      expect(calls).toBe(1);
    } finally {
      localStorageMock.setItem = originalSet;
    }
  });

  test("viewer admission carries no player admission key", async () => {
    let body: Record<string, unknown> = {};
    globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return joined();
    }) as unknown as typeof fetch;
    await enterArena(CODE, true);
    expect(body).toEqual({ code: CODE });
  });
});

describe("Arena host seat expiry", () => {
  test("createArena keeps expiresAt and readSeat drops an expired host seat", async () => {
    const expiresAt = Date.now() + 3_600_000;
    globals.fetch = (async () =>
      Response.json({
        roomId: "room-1",
        deviceId: "dev-1",
        code: "ABCDEFGH",
        viewerCode: "BCDEFGHJ",
        expiresAt,
      })) as unknown as typeof fetch;
    const auth = { headers: () => ({}) } as unknown as AuthSession;
    const seat: Seat = await createArena(
      auth,
      { quiz: {}, settings: {}, createKey: "k".repeat(22) } as unknown as ArenaCreate,
      TOKEN,
    );
    expect(seat).toEqual({ roomId: "room-1", token: TOKEN, owner: true, expiresAt });
    rememberSeat("host:sub:room-1", seat);
    expect(readSeat("host:sub:room-1")).toEqual(seat);
    sessionStorageMock.setItem(
      "mq:arena:host:sub:room-1",
      JSON.stringify({ ...seat, expiresAt: Date.now() - 1 }),
    );
    expect(readSeat("host:sub:room-1")).toBeNull();
    expect(sessionStorageMock.getItem("mq:arena:host:sub:room-1")).toBeNull();
  });
});
