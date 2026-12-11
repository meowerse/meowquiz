import { b64urlEncode } from "./bff/crypto";

/** A fake Meowerse Auth: ES256 id_tokens, JWKS, refresh rotation WITH reuse detection (revokes the family). */
export const ISSUER = "https://auth.test";
export const CLIENT_ID = "mw_test";
export const CLIENT_SECRET = "s3cret";

export interface Deferred {
  promise: Promise<void>;
  resolve(value?: void): void;
}
export const deferred = (): Deferred => Promise.withResolvers<void>() as unknown as Deferred;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const basicOk = (request: Request): boolean =>
  request.headers.get("authorization") === `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`;

export async function fakeAuth(clock: { now: number }) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "k1",
    alg: "ES256",
    use: "sig",
  };
  const enc = new TextEncoder();
  const state = {
    mode: "up" as "up" | "down" | "429",
    gate: null as Deferred | null,
    /** Called once a refresh request has arrived (after the reuse check ran). */
    onRefresh: null as (() => void) | null,
    presentations: 0,
    reuse: 0,
    revokedFamilies: new Set<number>(),
    revokeCalls: 0,
  };
  const codes = new Map<string, { sub: string; nonce: string; challenge: string }>();
  const tokens = new Map<string, { family: number; used: boolean; sub: string }>();
  let n = 0;

  /** Signs with the fake Auth's key; `header` lets a test mint lifecycle tokens (`typ`) or a wrong `kid`. */
  const signWith = async (
    header: Record<string, unknown>,
    claims: Record<string, unknown>,
  ): Promise<string> => {
    const part = (o: unknown): string => b64urlEncode(enc.encode(JSON.stringify(o)));
    const head = part(header);
    const body = part(claims);
    const sig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      enc.encode(`${head}.${body}`),
    );
    return `${head}.${body}.${b64urlEncode(new Uint8Array(sig))}`;
  };
  const sign = (claims: Record<string, unknown>): Promise<string> =>
    signWith({ alg: "ES256", typ: "JWT", kid: "k1" }, claims);
  const mint = (family: number, sub: string): string => {
    n += 1;
    const token = `rt_${n}`;
    tokens.set(token, { family, used: false, sub });
    return token;
  };
  async function fetchImpl(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (state.mode === "down" && url.pathname !== "/jwks")
      return new Response("down", { status: 503 });
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (!basicOk(request)) return json({ error: "invalid_client" }, 401);
    const form = new URLSearchParams(await request.text());
    if (url.pathname === "/token" && form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const challenge = b64urlEncode(
        new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))),
      );
      if (!code || code.challenge !== challenge) return json({ error: "invalid_grant" }, 400);
      n += 1;
      const now = Math.floor(clock.now / 1000);
      return json({
        id_token: await sign({
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: code.sub,
          nonce: code.nonce,
          token_use: "id",
          iat: now,
          exp: now + 900,
          auth_time: now,
        }),
        refresh_token: mint(n, code.sub),
        expires_in: 900,
      });
    }
    if (url.pathname === "/token" && form.get("grant_type") === "refresh_token") {
      state.presentations += 1;
      const token = tokens.get(form.get("refresh_token") ?? "");
      state.onRefresh?.();
      if (state.mode === "429") return json({ error: "rate_limited" }, 429);
      if (state.gate) await state.gate.promise;
      if (!token || state.revokedFamilies.has(token.family))
        return json({ error: "invalid_grant" }, 400);
      if (token.used) {
        state.reuse += 1;
        state.revokedFamilies.add(token.family); // reuse detection: the whole family dies
        return json({ error: "invalid_grant" }, 400);
      }
      token.used = true;
      return json({ refresh_token: mint(token.family, token.sub), expires_in: 900 });
    }
    if (url.pathname === "/revoke") {
      state.revokeCalls += 1;
      const token = tokens.get(form.get("token") ?? "");
      if (token) state.revokedFamilies.add(token.family);
      return json({});
    }
    return new Response("nope", { status: 404 });
  }

  return {
    state,
    signWith,
    fetch: fetchImpl as typeof fetch,
    /** What Auth would redirect back with after the user signed in. */
    issueCode(sub: string, nonce: string, challenge: string): string {
      const code = `code_${codes.size + 1}_${n}`;
      codes.set(code, { sub, nonce, challenge });
      return code;
    },
  };
}
