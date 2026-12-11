import { describe, expect, test } from "bun:test";
import type { Resolved, SessionResolver } from "./env";
import { NO_MEDIA } from "./test-sql";
import { AuthUnavailableError, PreviewOnlyError, createCookieAuth, resolveAuth } from "./verifier";

const ORIGIN = "https://app.test";
const NOW = 1_800_000_000;
const OK = {
  ok: true,
  sub: "acct_a",
  authTime: NOW,
  createdAt: NOW * 1000,
  sref: "sref_1",
} as const;

const resolver = (
  over: Partial<Extract<Resolved, { ok: true }>> | Extract<Resolved, { ok: false }> = {},
): SessionResolver & { calls: number } => ({
  calls: 0,
  async resolve() {
    this.calls += 1;
    return "reason" in over ? over : { ...OK, ...over };
  },
  check: async () => ({}),
  ...NO_MEDIA,
});

const req = (init: { method?: string; headers?: Record<string, string> } = {}): Request =>
  new Request("https://rooms.test/api/rooms/mine", {
    method: init.method ?? "GET",
    headers: init.headers ?? {},
  });
const cookie = { cookie: "__Host-mq_sid=abc" };

const auth = (session: SessionResolver) => createCookieAuth(session, [ORIGIN], () => NOW);

describe("cookie principal", () => {
  test("a GET with the session cookie resolves sub and sref; no cookie is null and never asks the library", async () => {
    const s = resolver();
    expect(await auth(s).principal(req({ headers: cookie }))).toEqual({
      sub: "acct_a",
      sref: "sref_1",
      authTime: NOW,
      createdAt: NOW * 1000,
    });
    expect(await auth(s).principal(req())).toBeNull();
    expect(s.calls).toBe(1);
  });

  test("a foreign Origin never reaches the session store; a non-GET needs Origin and x-mq-csrf", async () => {
    const s = resolver();
    const a = auth(s);
    expect(
      await a.principal(req({ headers: { ...cookie, origin: "https://evil.test" } })),
    ).toBeNull();
    expect(
      await a.principal(req({ headers: { ...cookie, origin: "https://x.alxnko.dev" } })),
    ).toBeNull(); // same-site, not same-origin
    expect(await a.principal(req({ method: "POST", headers: cookie }))).toBeNull(); // no Origin
    expect(
      await a.principal(req({ method: "POST", headers: { ...cookie, origin: ORIGIN } })),
    ).toBeNull(); // no csrf header
    expect(s.calls).toBe(0);
    const post = { method: "POST", headers: { ...cookie, origin: ORIGIN, "x-mq-csrf": "1" } };
    expect((await a.principal(req(post)))?.sub).toBe("acct_a");
  });

  test("a WebSocket upgrade needs the EXACT Origin: absent or foreign is not a principal", async () => {
    const s = resolver();
    const a = auth(s);
    const upgrade = { upgrade: true };
    expect(await a.principal(req({ headers: cookie }), upgrade)).toBeNull(); // no Origin
    expect(
      await a.principal(req({ headers: { ...cookie, origin: "https://x.alxnko.dev" } }), upgrade),
    ).toBeNull();
    expect(await a.principal(req({ headers: { ...cookie, origin: "null" } }), upgrade)).toBeNull();
    expect(s.calls).toBe(0);
    // an upgrade needs no csrf header (browsers cannot set one), only the exact origin
    expect(
      (await a.principal(req({ headers: { ...cookie, origin: ORIGIN } }), upgrade))?.sref,
    ).toBe("sref_1");
  });

  test("fresh: authTime within 300 s only", async () => {
    const headers = { ...cookie, origin: ORIGIN };
    expect((await auth(resolver({ authTime: NOW - 299 })).fresh(req({ headers })))?.sub).toBe(
      "acct_a",
    );
    expect(await auth(resolver({ authTime: NOW - 301 })).fresh(req({ headers }))).toBeNull();
    expect(await auth(resolver({ authTime: NOW + 3600 })).fresh(req({ headers }))).toBeNull();
  });

  test("none, ended and gone are null; preview is PreviewOnlyError; an unreachable library is 'try later', never a sign-out", async () => {
    for (const reason of ["none", "ended", "gone"] as const) {
      expect(
        await auth(resolver({ ok: false, reason })).principal(req({ headers: cookie })),
      ).toBeNull();
    }
    await expect(
      auth(resolver({ ok: false, reason: "preview" })).principal(req({ headers: cookie })),
    ).rejects.toBeInstanceOf(PreviewOnlyError);
    const broken: SessionResolver = {
      resolve: () => Promise.reject(new Error("down")),
      check: async () => ({}),
      ...NO_MEDIA,
    };
    await expect(auth(broken).principal(req({ headers: cookie }))).rejects.toBeInstanceOf(
      AuthUnavailableError,
    );
  });

  test("Authorization is ignored in bff mode: the cookie alone decides", async () => {
    const s = resolver();
    const a = auth(s);
    expect(
      await a.principal(req({ headers: { authorization: "Bearer synthetic:alice" } })),
    ).toBeNull();
    expect(
      (await a.principal(req({ headers: { authorization: "Bearer x", ...cookie } })))?.sub,
    ).toBe("acct_a");
  });
});

describe("mode selection", () => {
  const base = { ENVIRONMENT: "production", ALLOWED_ORIGINS: ORIGIN };
  const session = resolver();

  test("bff fails closed without the SESSION binding or origins", () => {
    expect(resolveAuth({ ...base, ROOM_AUTH: "bff" }).ok).toBe(false);
    expect(
      resolveAuth({ ...base, ROOM_AUTH: "bff", SESSION: session, ALLOWED_ORIGINS: "" }).ok,
    ).toBe(false);
    expect(resolveAuth({ ...base, ROOM_AUTH: "bff", SESSION: session }).ok).toBe(true);
  });

  test("the retired OIDC bearer modes are gone: they fail closed", () => {
    for (const mode of ["oidc", "oidc+bff"]) {
      expect(resolveAuth({ ...base, ROOM_AUTH: mode, SESSION: session }).ok).toBe(false);
    }
    expect(resolveAuth({ ENVIRONMENT: "staging" }).ok).toBe(false);
    expect(
      resolveAuth({ ...base, ROOM_AUTH: "bff", SESSION: session, ENVIRONMENT: "weird" }).ok,
    ).toBe(false);
  });

  test("synthetic identities are never honoured in staging or production", async () => {
    for (const environment of ["staging", "production", "preview", ""]) {
      expect(resolveAuth({ ENVIRONMENT: environment, ROOM_AUTH: "synthetic" }).ok).toBe(false);
    }
    const dev = resolveAuth({ ENVIRONMENT: "dev", ROOM_AUTH: "synthetic" });
    if (!dev.ok) throw new Error("expected synthetic mode");
    const alice = req({ headers: { authorization: "Bearer synthetic:alice" } });
    expect((await dev.principal(alice))?.sub).toBe("alice");
  });
});
