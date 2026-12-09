import { describe, expect, test } from "bun:test";
import type { SessionResolver } from "./env";
import { AuthUnavailableError, createCookieAuth, resolveAuth } from "./verifier";

const ORIGIN = "https://app.test";
const NOW = 1_800_000_000;

const resolver = (
  over: Partial<{ sub: string; authTime: number }> | null = {},
): SessionResolver & { calls: number } => ({
  calls: 0,
  async resolve() {
    this.calls += 1;
    return over === null ? null : { sub: "acct_a", authTime: NOW, createdAt: NOW * 1000, ...over };
  },
});

const req = (init: { method?: string; headers?: Record<string, string> } = {}): Request =>
  new Request("https://rooms.test/api/rooms/mine", {
    method: init.method ?? "GET",
    headers: init.headers ?? {},
  });
const cookie = { cookie: "__Host-mq_sid=abc" };

describe("cookie principal (C23)", () => {
  const auth = (session: SessionResolver, bearer = null as ReturnType<typeof stubBearer> | null) =>
    createCookieAuth(session, bearer, [ORIGIN], () => NOW);

  test("a GET with the session cookie resolves the sub; no cookie is null", async () => {
    const s = resolver();
    expect(await auth(s).principal(req({ headers: cookie }))).toBe("acct_a");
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
    expect(
      await a.principal(
        req({ method: "POST", headers: { ...cookie, origin: ORIGIN, "x-mq-csrf": "1" } }),
      ),
    ).toBe("acct_a");
  });

  test("fresh: authTime within 300 s only", async () => {
    const headers = { ...cookie, origin: ORIGIN };
    expect(await auth(resolver({ authTime: NOW - 299 })).fresh(req({ headers }))).toBe("acct_a");
    expect(await auth(resolver({ authTime: NOW - 301 })).fresh(req({ headers }))).toBeNull();
    expect(await auth(resolver({ authTime: NOW + 3600 })).fresh(req({ headers }))).toBeNull();
  });

  test("an unknown or ended session is null; an unreachable library is 'try later', never a sign-out", async () => {
    expect(await auth(resolver(null)).principal(req({ headers: cookie }))).toBeNull();
    const broken: SessionResolver = { resolve: () => Promise.reject(new Error("down")) };
    await expect(auth(broken).principal(req({ headers: cookie }))).rejects.toBeInstanceOf(
      AuthUnavailableError,
    );
  });

  test("bearer keeps working in oidc+bff; a request with Authorization is never read as a cookie", async () => {
    const s = resolver();
    const a = auth(s, stubBearer());
    expect(await a.principal(req({ headers: { authorization: "Bearer x", ...cookie } }))).toBe(
      "bearer-sub",
    );
    expect(s.calls).toBe(0);
    expect(await a.principal(req({ headers: cookie }))).toBe("acct_a");
  });
});

function stubBearer() {
  return {
    ok: true as const,
    principal: async () => "bearer-sub",
    fresh: async () => "bearer-sub",
  };
}

describe("mode selection", () => {
  const base = { ENVIRONMENT: "staging", ALLOWED_ORIGINS: ORIGIN };
  const session = resolver();

  test("bff modes fail closed without the SESSION binding or origins", () => {
    expect(resolveAuth({ ...base, ROOM_AUTH: "bff" }).ok).toBe(false);
    expect(
      resolveAuth({ ...base, ROOM_AUTH: "bff", SESSION: session, ALLOWED_ORIGINS: "" }).ok,
    ).toBe(false);
    expect(resolveAuth({ ...base, ROOM_AUTH: "oidc+bff", SESSION: session }).ok).toBe(false); // bearer half unconfigured
  });

  test("bff is cookie-only; oidc+bff needs the OIDC config too; today's modes are unchanged", async () => {
    const cookieOnly = resolveAuth({ ...base, ROOM_AUTH: "bff", SESSION: session });
    expect(cookieOnly.ok).toBe(true);
    if (cookieOnly.ok)
      expect(
        await cookieOnly.principal(req({ headers: { authorization: "Bearer x" } })),
      ).toBeNull();
    const both = resolveAuth({
      ...base,
      ROOM_AUTH: "oidc+bff",
      SESSION: session,
      AUTH_ISSUER: "https://auth.test",
      AUTH_CLIENT_ID: "c",
      AUTH_RESOURCE_AUD: "aud",
    });
    expect(both.ok).toBe(true);
    expect(
      resolveAuth({
        ENVIRONMENT: "staging",
        ROOM_AUTH: "oidc",
        AUTH_ISSUER: "https://auth.test",
        AUTH_CLIENT_ID: "c",
        AUTH_RESOURCE_AUD: "a",
      }).ok,
    ).toBe(true);
    expect(resolveAuth({ ENVIRONMENT: "staging" }).ok).toBe(false);
    expect(
      resolveAuth({ ...base, ROOM_AUTH: "bff", SESSION: session, ENVIRONMENT: "weird" }).ok,
    ).toBe(false);
  });
});
