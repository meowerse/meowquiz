import type { Env, SessionResolver } from "./env";

/**
 * R-AUTH. Two honoured modes, everything else fails closed (the Worker answers 503 on every
 * request):
 *
 * - `ROOM_AUTH=synthetic`: only when `ENVIRONMENT` is `dev` or `test` (harness identities).
 * - `ROOM_AUTH=oidc`: Meowerse Auth access tokens, verified offline against the issuer's JWKS.
 *   Needs `AUTH_ISSUER` (https), `AUTH_CLIENT_ID` and `AUTH_RESOURCE_AUD`, otherwise 503.
 *
 * The OIDC verifier mirrors `@meowerse/auth` (private, unpublished workspace package with no
 * access-token verifier): ES256 only, `kid` required, single-flight bounded JWKS cache, one
 * forced refetch on an unknown `kid` (at most one per 30 s), 60 s clock skew. Access tokens are
 * stateless here: a token revoked at the issuer stays usable for its 15 minute lifetime. That is
 * acceptable because a principal is only needed to create a room, redeem a privileged code,
 * claim a pairing and recover; running games use device tokens.
 */
export class AuthUnavailableError extends Error {}

export interface Principal {
  /** The account id (`sub`). */
  sub: string;
}

export type AuthMode =
  | {
      ok: true;
      /** `null` = no or invalid credentials (401). Throws `AuthUnavailableError` when the issuer is unreachable (503). */
      principal(request: Request): Promise<string | null>;
      /** Owner recovery: the principal plus proof the account authenticated within the last five minutes. */
      fresh(request: Request): Promise<string | null>;
    }
  | { ok: false; reason: string };

export interface OidcConfig {
  issuer: string;
  clientId: string;
  resourceAud: string;
}

export interface OidcDeps {
  fetch?: typeof fetch;
  /** Clock in ms. */
  now?: () => number;
}

const SYNTHETIC_SUB = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKEW_SECONDS = 60;
const FORCED_REFETCH_MIN_MS = 30_000;
const JWKS_TTL_MS = 3_600_000;
const JWKS_MAX_KEYS = 20;
export const FRESH_AUTH_SECONDS = 300;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// ---- JWKS ----------------------------------------------------------------------------------

export interface JwksSource {
  key(kid: string): Promise<JsonWebKey | null>;
}

const find = (keys: JsonWebKey[], kid: string): JsonWebKey | null =>
  keys.find((k) => (k as { kid?: string }).kid === kid) ?? null;

/** Single-flight, bounded JWKS cache. A failed fetch never replaces a good cache. */
export function createJwksSource(issuer: string, deps: OidcDeps = {}): JwksSource {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let cache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;
  let inflight: Promise<JsonWebKey[]> | null = null;
  let lastForcedAt: number | null = null;

  function load(): Promise<JsonWebKey[]> {
    inflight ??= (async () => {
      await Promise.resolve(); // `finally` must run after `inflight` is assigned even if fetch throws at once
      try {
        const response = await doFetch(`${issuer}/jwks`);
        if (!response.ok) throw new AuthUnavailableError("jwks status");
        const body = (await response.json()) as { keys?: unknown };
        if (!body || !Array.isArray(body.keys)) throw new AuthUnavailableError("jwks shape");
        const keys = (body.keys as unknown[])
          .filter(
            (k): k is JsonWebKey =>
              typeof k === "object" &&
              k !== null &&
              typeof (k as { kid?: unknown }).kid === "string" &&
              (k as { kty?: unknown }).kty === "EC",
          )
          .slice(0, JWKS_MAX_KEYS);
        if (keys.length === 0) throw new AuthUnavailableError("jwks empty");
        cache = { keys, fetchedAt: now() };
        return keys;
      } catch (error) {
        throw error instanceof AuthUnavailableError ? error : new AuthUnavailableError("jwks");
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    async key(kid) {
      const fresh = cache !== null && now() - cache.fetchedAt < JWKS_TTL_MS;
      const keys = fresh && cache ? cache.keys : await load();
      const hit = find(keys, kid);
      if (hit) return hit;
      // Keys were fetched just now: a forced refetch cannot help.
      if (!fresh) return null;
      // Rotation: one forced refetch, joining an in-flight one, at most one per 30 s so a
      // garbage `kid` cannot make this Worker hammer the issuer.
      if (!inflight) {
        if (lastForcedAt !== null && now() - lastForcedAt < FORCED_REFETCH_MIN_MS) return null;
        lastForcedAt = now();
      }
      return find(await load(), kid);
    },
  };
}

// ---- JWT -----------------------------------------------------------------------------------

type Claims = Record<string, unknown>;

const object = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

async function verifyJwt(
  token: string,
  jwks: JwksSource,
  typ: "at+jwt" | "JWT",
  now: number,
): Promise<Claims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 4096) return null;
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Claims;
  try {
    header = JSON.parse(decoder.decode(b64urlDecode(h))) as Record<string, unknown>;
    payload = JSON.parse(decoder.decode(b64urlDecode(p))) as Claims;
  } catch {
    return null;
  }
  if (!object(header) || !object(payload)) return null;
  // Pin the algorithm before touching any key: never trust the token to pick it.
  if (header["alg"] !== "ES256" || header["typ"] !== typ || typeof header["kid"] !== "string") {
    return null;
  }
  const jwk = await jwks.key(header["kid"]);
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      b64urlDecode(s),
      encoder.encode(`${h}.${p}`),
    );
    if (!ok) return null;
  } catch {
    return null;
  }
  const exp = payload["exp"];
  if (!num(exp) || now > exp + SKEW_SECONDS) return null;
  const nbf = payload["nbf"];
  if (nbf !== undefined && (!num(nbf) || now + SKEW_SECONDS < nbf)) return null;
  const iat = payload["iat"];
  if (iat !== undefined && (!num(iat) || iat > now + SKEW_SECONDS)) return null;
  return payload;
}

const bearer = (request: Request): string => {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
};

export function createOidcVerifier(
  config: OidcConfig,
  deps: OidcDeps = {},
  source: JwksSource = createJwksSource(config.issuer, deps),
): Extract<AuthMode, { ok: true }> {
  const clock = (): number => Math.floor((deps.now ?? Date.now)() / 1000);

  async function access(request: Request): Promise<{ sub: string; token: string } | null> {
    const token = bearer(request);
    if (!token) return null;
    const claims = await verifyJwt(token, source, "at+jwt", clock());
    // typ + token_use + the fixed resource audience (RFC 9068), then OUR client: the audience is
    // shared by every Meowerse relying party, so without `client_id` a Meowsenger token would
    // open rooms.
    if (
      !claims ||
      claims["token_use"] !== "access" ||
      claims["iss"] !== config.issuer ||
      claims["aud"] !== config.resourceAud ||
      claims["client_id"] !== config.clientId ||
      typeof claims["sub"] !== "string" ||
      claims["sub"] === "" ||
      claims["sub"].length > 128
    ) {
      return null;
    }
    return { sub: claims["sub"], token };
  }

  return {
    ok: true,
    async principal(request) {
      return (await access(request))?.sub ?? null;
    },
    async fresh(request) {
      const at = await access(request);
      const idToken = request.headers.get("x-id-token") ?? "";
      if (!at || !idToken) return null;
      const now = clock();
      const claims = await verifyJwt(idToken, source, "JWT", now);
      if (
        !claims ||
        claims["token_use"] !== "id" ||
        claims["iss"] !== config.issuer ||
        claims["aud"] !== config.clientId ||
        (claims["azp"] !== undefined && claims["azp"] !== config.clientId) ||
        claims["sub"] !== at.sub
      ) {
        return null;
      }
      const authTime = claims["auth_time"];
      if (
        typeof authTime !== "number" ||
        !Number.isFinite(authTime) ||
        authTime > now + SKEW_SECONDS ||
        now - authTime > FRESH_AUTH_SECONDS
      ) {
        return null;
      }
      // The id_token must belong to THIS access token (OIDC at_hash: left half of SHA-256).
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", encoder.encode(at.token)),
      );
      if (claims["at_hash"] !== b64urlEncode(digest.slice(0, 16))) return null;
      return at.sub;
    },
  };
}

// ---- BFF cookie principal (ROOM_AUTH=oidc+bff | bff) -----------------------------------------

const SESSION_COOKIE = /(?:^|;\s*)__Host-mq_sid=/;

/**
 * Cookie principal behind the same `AuthMode` seam: HTTP bodies, the WS subprotocol, device tokens
 * and pairing are unchanged; the client just stops sending `Authorization`. `bearer` is the OIDC
 * verifier when `oidc+bff` (bearer stays accepted until `ROOM_AUTH=bff` retires it).
 * A request that carries `Authorization` is never read as a cookie request.
 * TODO(PR-C, lifecycle design section 8): apply the rooms `erased` and `revoked_before[sub]` checks to
 * `createdAt` here; until PR-C lands the registry tables do not exist, and the library itself
 * answers 410 / deletes sessions on purge and BCL.
 */
export function createCookieAuth(
  session: SessionResolver,
  bearer: Extract<AuthMode, { ok: true }> | null,
  allowedOrigins: string[],
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Extract<AuthMode, { ok: true }> {
  async function viaCookie(request: Request): Promise<{ sub: string; authTime: number } | null> {
    if (request.headers.get("authorization")) return null;
    const cookie = request.headers.get("cookie") ?? "";
    if (!SESSION_COOKIE.test(cookie)) return null;
    const origin = request.headers.get("origin");
    const safe = request.method === "GET" || request.method === "HEAD";
    // SameSite=Lax is not enough: every *.alxnko.dev host is same-site. A cookie request must come
    // from an allowed origin; a non-GET also needs the custom header (forces a CORS preflight).
    if (origin !== null && !allowedOrigins.includes(origin)) return null;
    if (!safe && (origin === null || request.headers.get("x-mq-csrf") !== "1")) return null;
    try {
      const r = await session.resolve(cookie, origin);
      return r ? { sub: r.sub, authTime: r.authTime } : null;
    } catch {
      throw new AuthUnavailableError("session");
    }
  }
  return {
    ok: true,
    async principal(request) {
      const c = await viaCookie(request);
      if (c) return c.sub;
      return bearer ? bearer.principal(request) : null;
    },
    async fresh(request) {
      const c = await viaCookie(request);
      if (c) {
        // authTime is in seconds; `/api/auth/login?fresh=1` (prompt=login) just refreshed it.
        return nowSeconds() - c.authTime <= FRESH_AUTH_SECONDS &&
          c.authTime <= nowSeconds() + SKEW_SECONDS
          ? c.sub
          : null;
      }
      return bearer ? bearer.fresh(request) : null;
    },
  };
}

// ---- mode selection ------------------------------------------------------------------------

const shared = new Map<string, JwksSource>();

function sharedSource(issuer: string): JwksSource {
  let source = shared.get(issuer);
  if (!source) {
    source = createJwksSource(issuer);
    shared.set(issuer, source);
  }
  return source;
}

const ENVIRONMENTS = new Set(["dev", "test", "staging", "production"]);

export function resolveAuth(
  env: Pick<
    Env,
    | "ENVIRONMENT"
    | "ROOM_AUTH"
    | "AUTH_ISSUER"
    | "AUTH_CLIENT_ID"
    | "AUTH_RESOURCE_AUD"
    | "SESSION"
    | "ALLOWED_ORIGINS"
  >,
  deps?: OidcDeps,
): AuthMode {
  const environment = env.ENVIRONMENT ?? "";
  if (env.ROOM_AUTH === "synthetic" && (environment === "dev" || environment === "test")) {
    const principal = async (request: Request): Promise<string | null> => {
      const header = request.headers.get("authorization") ?? "";
      const sub = header.startsWith("Bearer synthetic:")
        ? header.slice("Bearer synthetic:".length)
        : "";
      return SYNTHETIC_SUB.test(sub) ? sub : null;
    };
    return {
      ok: true,
      principal,
      // Harness stand-in for "signed in again just now".
      fresh: async (request) =>
        request.headers.get("x-synthetic-fresh") === "1" ? principal(request) : null,
    };
  }
  if ((env.ROOM_AUTH === "oidc+bff" || env.ROOM_AUTH === "bff") && ENVIRONMENTS.has(environment)) {
    if (!env.SESSION) return { ok: false, reason: "bff auth needs the SESSION binding" };
    const origins = (env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (origins.length === 0) return { ok: false, reason: "bff auth needs ALLOWED_ORIGINS" };
    let bearer: Extract<AuthMode, { ok: true }> | null = null;
    if (env.ROOM_AUTH === "oidc+bff") {
      const inner = resolveAuth({ ...env, ROOM_AUTH: "oidc" }, deps);
      if (!inner.ok) return inner;
      bearer = inner;
    }
    return createCookieAuth(env.SESSION, bearer, origins);
  }
  if (env.ROOM_AUTH === "oidc" && ENVIRONMENTS.has(environment)) {
    const issuer = (env.AUTH_ISSUER ?? "").replace(/\/$/, "");
    const clientId = env.AUTH_CLIENT_ID ?? "";
    const resourceAud = env.AUTH_RESOURCE_AUD ?? "";
    if (!issuer.startsWith("https://") || !clientId || !resourceAud) {
      return { ok: false, reason: "oidc auth is not configured" };
    }
    const config = { issuer, clientId, resourceAud };
    return createOidcVerifier(config, deps ?? {}, deps ? undefined : sharedSource(issuer));
  }
  return { ok: false, reason: `auth mode unavailable for environment "${environment}"` };
}
