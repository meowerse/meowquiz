import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env, Namespace } from "./env";
import { app, originAllowed } from "./worker";

const root = join(import.meta.dir, "..");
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
const env = (e: Partial<Env>): Env => ({ ROOM: untouchable, REGISTRY: untouchable, ...e });
const TEST = { ENVIRONMENT: "test", ROOM_AUTH: "synthetic" };

describe("Origin checks", () => {
  test("no Origin (non-browser) is allowed; unknown origins are not", () => {
    expect(originAllowed(undefined, env({ ENVIRONMENT: "production" }))).toBe(true);
    expect(originAllowed("https://evil.test", env({ ENVIRONMENT: "production" }))).toBe(false);
    expect(originAllowed("http://127.0.0.1:4173", env({ ENVIRONMENT: "production" }))).toBe(false);
  });

  test("the allowlist is exact; dev/test also accept loopback", () => {
    const e = env({
      ENVIRONMENT: "staging",
      ALLOWED_ORIGINS: "https://quiz.alxnko.dev, https://s.test",
    });
    expect(originAllowed("https://quiz.alxnko.dev", e)).toBe(true);
    expect(originAllowed("https://s.test", e)).toBe(true);
    expect(originAllowed("https://quiz.alxnko.dev.evil.test", e)).toBe(false);
    expect(originAllowed("http://quiz.alxnko.dev", e)).toBe(false);
    expect(originAllowed("http://localhost:5173", env(TEST))).toBe(true);
    expect(originAllowed("http://localhost.evil.test", env(TEST))).toBe(false);
    expect(originAllowed("not a url", env(TEST))).toBe(false);
  });

  test("a foreign Origin is refused before auth or any Durable Object, on HTTP and WebSocket", async () => {
    for (const [method, path] of [
      ["POST", "/api/rooms"],
      ["POST", "/api/join"],
      ["GET", "/api/rooms/abc/ws"],
    ] as const) {
      const response = await app.request(
        path,
        {
          method,
          headers: { origin: "https://evil.test", authorization: "Bearer synthetic:alice" },
        },
        env(TEST),
      );
      expect([path, response.status]).toEqual([path, 403]);
    }
  });
});

describe("owner recovery guard", () => {
  test("a malformed room id is a 404 before the body or freshness is examined", async () => {
    const response = await app.request(
      "/api/rooms/abc/devices",
      { method: "POST", body: "{}", headers: { authorization: "Bearer synthetic:alice" } },
      env(TEST),
    );
    expect(response.status).toBe(404);
  });
});

const read = (name: string): Record<string, unknown> =>
  Bun.JSONC.parse(readFileSync(join(root, name), "utf8")) as Record<string, unknown>;
const vars = (c: Record<string, unknown>): Record<string, unknown> =>
  (c["vars"] as Record<string, unknown> | undefined) ?? {};

describe("configuration files", () => {
  test("production rooms worker has no route, no workers.dev and no auth mode", () => {
    const prod = read("rooms/wrangler.jsonc");
    expect(prod["routes"]).toBeUndefined();
    expect(prod["route"]).toBeUndefined();
    expect(prod["workers_dev"]).toBe(false);
    expect(vars(prod)["ROOM_AUTH"]).toBeUndefined();
    expect(vars(prod)["ENVIRONMENT"]).toBeUndefined();
  });

  test("staging is a separate worker, never synthetic, never routed", () => {
    const prod = read("rooms/wrangler.jsonc");
    const staging = read("rooms/wrangler.staging.jsonc");
    expect(staging["name"]).not.toBe(prod["name"]);
    expect(staging["routes"]).toBeUndefined();
    expect(vars(staging)["ENVIRONMENT"]).toBe("staging");
    expect(vars(staging)["ROOM_AUTH"]).toBe("oidc");
  });

  test("no committed config enables synthetic identities", () => {
    for (const file of [
      "rooms/wrangler.jsonc",
      "rooms/wrangler.staging.jsonc",
      "rooms/wrangler.e2e.jsonc",
      "wrangler.jsonc",
    ]) {
      expect(JSON.stringify(read(file))).not.toContain("synthetic");
    }
  });
});
