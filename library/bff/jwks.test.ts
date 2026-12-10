import { describe, expect, test } from "bun:test";
import { JwksUnavailableError, createJwksSource } from "./jwks";

const ISS = "https://auth.test";

async function makeJwk(kid: string): Promise<JsonWebKey & { kid: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  return { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg: "ES256" };
}

function harness(initial: JsonWebKey[]) {
  const state = { keys: initial, calls: 0, down: false, now: 1_800_000_000_000 };
  const fetcher = (async () => {
    state.calls += 1;
    if (state.down) return new Response("no", { status: 500 });
    return Response.json({ keys: state.keys });
  }) as unknown as typeof fetch;
  return { state, source: createJwksSource(ISS, { fetch: fetcher, now: () => state.now }) };
}

describe("issuer JWKS source", () => {
  test("key rotation: a new kid triggers one refetch, then is found", async () => {
    const [k1, k2] = [await makeJwk("k1"), await makeJwk("k2")];
    const { source, state } = harness([k1]);
    expect(await source.key("k1")).toEqual(k1);
    state.keys = [k1, k2];
    expect(await source.key("k2")).toEqual(k2);
    expect(state.calls).toBe(2);
  });

  test("a garbage kid cannot make us hammer the issuer (one forced refetch per 30 s)", async () => {
    const { source, state } = harness([await makeJwk("k1")]);
    await source.key("k1");
    expect(await source.key("ghost")).toBeNull();
    expect(await source.key("ghost")).toBeNull();
    expect(state.calls).toBe(2);
    state.now += 31_000;
    expect(await source.key("ghost")).toBeNull();
    expect(state.calls).toBe(3);
  });

  test("an outage is unavailable, never 'no key', and a good cache keeps serving", async () => {
    const { source, state } = harness([await makeJwk("k1")]);
    state.down = true;
    await expect(source.key("k1")).rejects.toBeInstanceOf(JwksUnavailableError);
    state.down = false;
    expect(await source.key("k1")).not.toBeNull();
    state.down = true;
    expect(await source.key("k1")).not.toBeNull();
    state.now += 3_600_001;
    await expect(source.key("k1")).rejects.toBeInstanceOf(JwksUnavailableError);
  });

  test("concurrent lookups share one fetch; an empty or non-EC set is unavailable", async () => {
    const { source, state } = harness([await makeJwk("k1")]);
    await Promise.all([1, 2, 3, 4, 5].map(() => source.key("k1")));
    expect(state.calls).toBe(1);
    const bad = createJwksSource(ISS, {
      fetch: (async () => Response.json({ keys: [{ kid: "a", kty: "RSA" }] })) as never,
    });
    await expect(bad.key("a")).rejects.toBeInstanceOf(JwksUnavailableError);
  });
});
