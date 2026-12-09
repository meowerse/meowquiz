import { createJwksSource, type JwksSource } from "../../rooms/verifier";
import { b64urlDecode } from "./crypto";

export { createJwksSource };
export type { JwksSource };

/** Confidential-client OIDC (spec 2.3). The id_token verify mirrors `rooms/verifier.ts` (ES256 only). */
export interface OidcCfg {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface OidcDeps {
  fetch: Fetch;
  jwks: JwksSource;
  /** Seconds. */
  nowSeconds(): number;
}

const SKEW = 60;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const decoder = new TextDecoder();
const enc = new TextEncoder();

export function authorizeUrl(
  cfg: OidcCfg,
  p: { state: string; nonce: string; challenge: string; fresh: boolean },
): string {
  const url = new URL(`${cfg.issuer}/authorize`);
  const params: Record<string, string> = {
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: "openid offline_access",
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    ...(p.fresh ? { prompt: "login", max_age: "0" } : {}),
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

const basic = (cfg: OidcCfg): string =>
  `Basic ${btoa(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`)}`;

async function post(
  cfg: OidcCfg,
  deps: OidcDeps,
  path: string,
  form: Record<string, string>,
): Promise<Response> {
  return deps.fetch(`${cfg.issuer}${path}`, {
    method: "POST",
    headers: {
      authorization: basic(cfg),
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(5000),
  });
}

export interface Tokens {
  idToken: string | null;
  refreshToken: string | null;
  expiresIn: number;
}

export async function exchangeCode(
  cfg: OidcCfg,
  deps: OidcDeps,
  code: string,
  verifier: string,
): Promise<Tokens | null> {
  try {
    const response = await post(cfg, deps, "/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: cfg.redirectUri,
    });
    if (!response.ok) return null;
    return readTokens((await response.json()) as Record<string, unknown>);
  } catch {
    return null;
  }
}

function readTokens(body: Record<string, unknown>): Tokens {
  return {
    idToken: typeof body["id_token"] === "string" ? body["id_token"] : null,
    refreshToken: typeof body["refresh_token"] === "string" ? body["refresh_token"] : null,
    expiresIn: typeof body["expires_in"] === "number" ? body["expires_in"] : 900,
  };
}

export type RefreshResult =
  | { kind: "ok"; tokens: Tokens }
  | { kind: "invalid_grant" }
  | { kind: "unavailable" };

/** A timeout, a 429, a 5xx or a network error is `unavailable` (grace path), never a session end (R8). */
export async function refresh(
  cfg: OidcCfg,
  deps: OidcDeps,
  refreshToken: string,
): Promise<RefreshResult> {
  try {
    const response = await post(cfg, deps, "/token", {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (response.status === 429 || response.status >= 500) return { kind: "unavailable" };
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok)
      return body["error"] === "invalid_grant"
        ? { kind: "invalid_grant" }
        : { kind: "unavailable" };
    return { kind: "ok", tokens: readTokens(body) };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function revoke(cfg: OidcCfg, deps: OidcDeps, refreshToken: string): Promise<boolean> {
  try {
    const response = await post(cfg, deps, "/revoke", {
      token: refreshToken,
      token_type_hint: "refresh_token",
    });
    return response.ok;
  } catch {
    return false;
  }
}

export interface IdClaims {
  sub: string;
  authTime: number;
}

/** Verifies signature (ES256, `kid` required), issuer, audience, nonce and time claims. */
export async function verifyIdToken(
  cfg: OidcCfg,
  deps: OidcDeps,
  token: string,
  nonce: string,
): Promise<IdClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 4096) return null;
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(decoder.decode(b64urlDecode(h))) as Record<string, unknown>;
    claims = JSON.parse(decoder.decode(b64urlDecode(p))) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (header["alg"] !== "ES256" || header["typ"] !== "JWT" || typeof header["kid"] !== "string")
    return null;
  try {
    const jwk = await deps.jwks.key(header["kid"]);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    if (
      !(await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        b64urlDecode(s),
        enc.encode(`${h}.${p}`),
      ))
    )
      return null;
  } catch {
    return null;
  }
  const now = deps.nowSeconds();
  const { exp, iat, auth_time: authTime } = claims as Record<string, unknown>;
  if (
    claims["token_use"] !== "id" ||
    claims["iss"] !== cfg.issuer ||
    claims["aud"] !== cfg.clientId ||
    (claims["azp"] !== undefined && claims["azp"] !== cfg.clientId) ||
    claims["nonce"] !== nonce ||
    typeof claims["sub"] !== "string" ||
    claims["sub"] === "" ||
    claims["sub"].length > 128 ||
    !num(exp) ||
    now > exp + SKEW ||
    (iat !== undefined && (!num(iat) || iat > now + SKEW)) ||
    !num(authTime) ||
    authTime > now + SKEW
  ) {
    return null;
  }
  return { sub: claims["sub"], authTime };
}
