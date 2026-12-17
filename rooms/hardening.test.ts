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
      // the identity seam asks the Registry about the account (R11); nothing else may be touched
      env({
        ...TEST,
        REGISTRY: {
          ...untouchable,
          idFromName: () => "reg",
          get: () => ({ fetch: async () => Response.json(false) }),
        },
      }),
    );
    expect(response.status).toBe(404);
  });
});

const read = (name: string): Record<string, unknown> =>
  Bun.JSONC.parse(readFileSync(join(root, name), "utf8")) as Record<string, unknown>;
const vars = (c: Record<string, unknown>): Record<string, unknown> =>
  (c["vars"] as Record<string, unknown> | undefined) ?? {};
const obs = (c: Record<string, unknown>): Record<string, unknown> =>
  c["observability"] as Record<string, unknown>;

describe("configuration files", () => {
  test("production rooms worker: three non-overlapping routes, bff auth, library binding, never synthetic", () => {
    const prod = read("rooms/wrangler.jsonc");
    const patterns = (prod["routes"] as { pattern: string }[]).map((r) => r.pattern).toSorted();
    expect(patterns).toEqual([
      "quiz.alxnko.dev/api/join*",
      "quiz.alxnko.dev/api/pairings*",
      "quiz.alxnko.dev/api/rooms*",
    ]);
    expect(prod["workers_dev"]).toBe(false);
    expect(vars(prod)["ROOM_AUTH"]).toBe("bff");
    expect(vars(prod)["ENVIRONMENT"]).toBe("production");
    expect(vars(prod)["ALLOWED_ORIGINS"]).toBe("https://quiz.alxnko.dev");
    expect(prod["services"]).toEqual([{ binding: "SESSION", service: "meowquiz-library" }]);
    // The library owns two app paths and the dedicated lifecycle host.
    const lib = read("library/wrangler.jsonc");
    const libPatterns = (lib["routes"] as { pattern: string }[]).map((r) => r.pattern).toSorted();
    expect(libPatterns).toEqual([
      "quiz-lc.alxnko.dev",
      "quiz.alxnko.dev/api/auth/*",
      "quiz.alxnko.dev/api/library/*",
    ]);
  });

  test("observability keeps invocation logs off, redacts queries, and allows no destinations", () => {
    const rooms = obs(read("rooms/wrangler.jsonc"));
    expect(rooms).toEqual({
      enabled: true,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false },
    });
    for (const file of ["library/wrangler.jsonc", "wrangler.jsonc"]) {
      expect(obs(read(file))).toEqual({ enabled: false });
    }
    for (const file of ["rooms/wrangler.jsonc", "library/wrangler.jsonc", "wrangler.jsonc"]) {
      const config = read(file);
      for (const sink of [
        "logpush",
        "tail_consumers",
        "streaming_tail_consumers",
        "otlp",
        "logfwdr",
      ]) {
        expect(sink in config).toBe(false);
      }
    }
  });

  test("no committed config enables synthetic identities", () => {
    for (const file of [
      "rooms/wrangler.jsonc",
      "rooms/wrangler.e2e.jsonc",
      "library/wrangler.jsonc",
      "wrangler.jsonc",
    ]) {
      expect(JSON.stringify(read(file))).not.toContain("synthetic");
    }
  });
});
