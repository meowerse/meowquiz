import { describe, expect, test } from "bun:test";
import {
  AuthUnavailableError,
  createJwksSource,
  createOidcVerifier,
  resolveAuth,
  type OidcConfig,
} from "./verifier";

const ISS = "https://auth.test";
const CONFIG: OidcConfig = { issuer: ISS, clientId: "mq_client", resourceAud: "https://api.test" };
const enc = new TextEncoder();
const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const b64json = (v: unknown): string => b64(enc.encode(JSON.stringify(v)));

interface Key {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey;
}
async function makeKey(kid: string): Promise<Key> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg: "ES256" };
  return { kid, privateKey: pair.privateKey, jwk };
}

async function sign(
  key: Key,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const h = b64json({ alg: "ES256", typ: "at+jwt", kid: key.kid, ...header });
  const p = b64json(claims);
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    enc.encode(`${h}.${p}`),
  );
  return `${h}.${p}.${b64(new Uint8Array(sig))}`;
}

const NOW = 1_800_000_000;
const access = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISS,
  sub: "acct_1",
  aud: CONFIG.resourceAud,
  client_id: CONFIG.clientId,
  token_use: "access",
  iat: NOW,
  exp: NOW + 900,
  ...extra,
});

function harness(initial: Key[]) {
  const state = { keys: initial, calls: 0, down: false, now: NOW * 1000 };
  const fetcher = (async () => {
    state.calls += 1;
    if (state.down) return new Response("no", { status: 500 });
    return Response.json({ keys: state.keys.map((k) => k.jwk) });
  }) as unknown as typeof fetch;
  const deps = { fetch: fetcher, now: () => state.now };
  return { state, verifier: createOidcVerifier(CONFIG, deps) };
}

const req = (token: string, extra: Record<string, string> = {}): Request =>
  new Request("https://x/", { headers: { authorization: `Bearer ${token}`, ...extra } });

describe("OIDC access token verification", () => {
  test("accepts a valid token and returns the subject", async () => {
    const key = await makeKey("k1");
    const { verifier } = harness([key]);
    expect(await verifier.principal(req(await sign(key, access())))).toBe("acct_1");
  });

  test("rejects wrong issuer, audience, client, missing token_use and an id_token", async () => {
    const key = await makeKey("k1");
    const { verifier } = harness([key]);
    for (const bad of [
      access({ iss: "https://evil.test" }),
      access({ aud: "https://other.test" }),
      access({ client_id: "meowsenger" }),
      access({ token_use: "id" }),
      access({ sub: "" }),
    ]) {
      expect(await verifier.principal(req(await sign(key, bad)))).toBeNull();
    }
    // typ JWT (id_token shape) is not an access token even with perfect claims
    expect(await verifier.principal(req(await sign(key, access(), { typ: "JWT" })))).toBeNull();
  });

  test("rejects alg none / HS256, a missing kid, a forged signature and garbage", async () => {
    const key = await makeKey("k1");
    const other = await makeKey("k1");
    const { verifier } = harness([key]);
    const p = b64json(access());
    for (const header of [
      { alg: "none", typ: "at+jwt", kid: "k1" },
      { alg: "HS256", typ: "at+jwt", kid: "k1" },
      { alg: "ES256", typ: "at+jwt" },
    ]) {
      expect(await verifier.principal(req(`${b64json(header)}.${p}.AAAA`))).toBeNull();
    }
    expect(await verifier.principal(req(await sign(other, access())))).toBeNull();
    for (const junk of ["", "a.b", "a.b.c", "x".repeat(5000)]) {
      expect(await verifier.principal(req(junk))).toBeNull();
    }
    expect(await verifier.principal(new Request("https://x/"))).toBeNull();
  });

  test("expiry and clock skew boundaries (60 s)", async () => {
    const key = await makeKey("k1");
    const { verifier, state } = harness([key]);
    const token = await sign(key, access());
    state.now = (NOW + 900 + 60) * 1000;
    expect(await verifier.principal(req(token))).toBe("acct_1");
    state.now = (NOW + 900 + 61) * 1000;
    expect(await verifier.principal(req(token))).toBeNull();
    state.now = NOW * 1000;
    expect(await verifier.principal(req(await sign(key, access({ iat: NOW + 60 }))))).toBe(
      "acct_1",
    );
    expect(await verifier.principal(req(await sign(key, access({ iat: NOW + 61 }))))).toBeNull();
    expect(await verifier.principal(req(await sign(key, access({ nbf: NOW + 61 }))))).toBeNull();
    expect(await verifier.principal(req(await sign(key, access({ exp: "soon" }))))).toBeNull();
  });

  test("key rotation: a new kid triggers one refetch, then is accepted", async () => {
    const k1 = await makeKey("k1");
    const k2 = await makeKey("k2");
    const { verifier, state } = harness([k1]);
    expect(await verifier.principal(req(await sign(k1, access())))).toBe("acct_1");
    expect(state.calls).toBe(1);
    state.keys = [k1, k2];
    expect(await verifier.principal(req(await sign(k2, access())))).toBe("acct_1");
    expect(state.calls).toBe(2);
  });

  test("a garbage kid cannot make us hammer the issuer (one forced refetch per 30 s)", async () => {
    const k1 = await makeKey("k1");
    const ghost = await makeKey("ghost");
    const { verifier, state } = harness([k1]);
    await verifier.principal(req(await sign(k1, access()))); // 1 load
    const token = await sign(ghost, access());
    expect(await verifier.principal(req(token))).toBeNull(); // forced refetch (2)
    expect(await verifier.principal(req(token))).toBeNull(); // throttled
    expect(await verifier.principal(req(token))).toBeNull();
    expect(state.calls).toBe(2);
    state.now += 31_000;
    expect(await verifier.principal(req(token))).toBeNull();
    expect(state.calls).toBe(3);
  });

  test("a JWKS outage is unavailable (503), never a false 401, and keeps a good cache", async () => {
    const key = await makeKey("k1");
    const { verifier, state } = harness([key]);
    const token = await sign(key, access());
    state.down = true;
    await expect(verifier.principal(req(token))).rejects.toBeInstanceOf(AuthUnavailableError);
    state.down = false;
    expect(await verifier.principal(req(token))).toBe("acct_1");
    state.down = true; // cached keys keep verifying through an outage
    expect(await verifier.principal(req(token))).toBe("acct_1");
    // after the TTL the refetch fails: unavailable, not a rejection
    state.now += 3_600_001;
    await expect(verifier.principal(req(token))).rejects.toBeInstanceOf(AuthUnavailableError);
  });

  test("concurrent verifications share one JWKS fetch", async () => {
    const key = await makeKey("k1");
    const { verifier, state } = harness([key]);
    const token = await sign(key, access());
    await Promise.all([1, 2, 3, 4, 5].map(() => verifier.principal(req(token))));
    expect(state.calls).toBe(1);
  });

  test("an empty or non-EC JWKS is unavailable", async () => {
    const source = createJwksSource(ISS, {
      fetch: (async () => Response.json({ keys: [{ kid: "a", kty: "RSA" }] })) as never,
    });
    await expect(source.key("a")).rejects.toBeInstanceOf(AuthUnavailableError);
  });
});

async function idToken(key: Key, accessToken: string, extra: Record<string, unknown> = {}) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(accessToken)));
  return sign(
    key,
    {
      iss: ISS,
      sub: "acct_1",
      aud: CONFIG.clientId,
      azp: CONFIG.clientId,
      token_use: "id",
      iat: NOW,
      exp: NOW + 300,
      auth_time: NOW - 10,
      at_hash: b64(digest.slice(0, 16)),
      ...extra,
    },
    { typ: "JWT" },
  );
}

describe("fresh authentication (owner recovery)", () => {
  test("accepts a recent id_token bound to the access token", async () => {
    const key = await makeKey("k1");
    const { verifier } = harness([key]);
    const at = await sign(key, access());
    expect(await verifier.fresh(req(at, { "x-id-token": await idToken(key, at) }))).toBe("acct_1");
  });

  test("rejects: no id_token, stale auth_time, other subject, other access token, wrong aud", async () => {
    const key = await makeKey("k1");
    const { verifier } = harness([key]);
    const at = await sign(key, access());
    const other = await sign(key, access({ jti: "other" }));
    const attempts: [string, string | null][] = [
      ["none", null],
      ["stale", await idToken(key, at, { auth_time: NOW - 301 })],
      ["future", await idToken(key, at, { auth_time: NOW + 120 })],
      ["subject", await idToken(key, at, { sub: "acct_2" })],
      ["binding", await idToken(key, other)],
      ["aud", await idToken(key, at, { aud: "someone_else" })],
      ["no auth_time", await idToken(key, at, { auth_time: undefined })],
      ["access as id", at],
    ];
    for (const [name, token] of attempts) {
      const got = await verifier.fresh(req(at, token ? { "x-id-token": token } : {}));
      expect([name, got]).toEqual([name, null]);
    }
  });
});

describe("resolveAuth modes", () => {
  test("oidc needs a complete https configuration, else fail closed", () => {
    const base = { ENVIRONMENT: "production", ROOM_AUTH: "oidc" };
    const full = { ...base, AUTH_ISSUER: ISS, AUTH_CLIENT_ID: "c", AUTH_RESOURCE_AUD: "a" };
    expect(resolveAuth(full).ok).toBe(true);
    for (const missing of [
      { ...full, AUTH_ISSUER: "" },
      { ...full, AUTH_ISSUER: "http://auth.test" },
      { ...full, AUTH_CLIENT_ID: "" },
      { ...full, AUTH_RESOURCE_AUD: "" },
      { ...full, ENVIRONMENT: "preview" },
      { ...full, ENVIRONMENT: "" },
    ]) {
      expect(resolveAuth(missing).ok).toBe(false);
    }
  });

  test("synthetic identities are never honoured in staging or production", () => {
    for (const environment of ["staging", "production", "preview", ""]) {
      expect(resolveAuth({ ENVIRONMENT: environment, ROOM_AUTH: "synthetic" }).ok).toBe(false);
    }
    expect(resolveAuth({ ENVIRONMENT: "dev", ROOM_AUTH: "synthetic" }).ok).toBe(true);
  });

  test("a synthetic header is not a valid oidc credential", async () => {
    const auth = resolveAuth({
      ENVIRONMENT: "staging",
      ROOM_AUTH: "oidc",
      AUTH_ISSUER: ISS,
      AUTH_CLIENT_ID: "c",
      AUTH_RESOURCE_AUD: "a",
    });
    if (!auth.ok) throw new Error("expected oidc mode");
    expect(await auth.principal(req("synthetic:alice"))).toBeNull();
  });
});
