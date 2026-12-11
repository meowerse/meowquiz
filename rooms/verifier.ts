import type { Env, SessionResolver } from "./env";

/**
 * R-AUTH. Two honoured modes, everything else fails closed (the Worker answers 503 on every
 * request):
 *
 * - `ROOM_AUTH=synthetic`: only when `ENVIRONMENT` is `dev` or `test` (harness identities).
 * - `ROOM_AUTH=bff`: the library's BFF session cookie, resolved over the `SESSION` service binding
 *   (`resolve` for identity, `check` for liveness; see `Room`). Needs `SESSION` and a non-empty
 *   `ALLOWED_ORIGINS`, otherwise 503.
 *
 * The browser never holds a token: there is no bearer path. Rooms store only the opaque `sref`
 * (the session row's `id_hash`) next to a privileged device credential.
 */
export class AuthUnavailableError extends Error {}
/** The account is not in the preview allowlist: the Worker answers 403 PREVIEW_ONLY. */
export class PreviewOnlyError extends Error {}

export interface Principal {
  /** The account id (`sub`). */
  sub: string;
  /** Opaque handle of the signed-in session (the library's `id_hash`). */
  sref: string;
  /** Auth session login time, seconds. */
  authTime: number;
  /** When the library session row was created, ms (R11 `revoked_before`). */
  createdAt: number;
}

export type AuthMode =
  | {
      ok: true;
      /**
       * `null` = no or invalid credentials (401). `upgrade`: a WebSocket upgrade, which honours
       * the cookie only with an exact `Origin` (cross-site WebSocket hijacking). Throws
       * `AuthUnavailableError` when the library or Auth is unreachable (503) and
       * `PreviewOnlyError` for an account outside the preview gate (403).
       */
      principal(request: Request, opts?: { upgrade?: boolean }): Promise<Principal | null>;
      /** Owner recovery: the principal plus proof the account authenticated within the last five minutes. */
      fresh(request: Request): Promise<Principal | null>;
    }
  | { ok: false; reason: string };

const SYNTHETIC_SUB = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKEW_SECONDS = 60;
export const FRESH_AUTH_SECONDS = 300;

const SESSION_COOKIE = /(?:^|;\s*)__Host-mq_sid=/;

/**
 * Cookie principal behind the `AuthMode` seam: HTTP bodies, the WS subprotocol, device tokens
 * and pairing are unchanged. `Authorization` is never read here: the cookie alone decides.
 */
export function createCookieAuth(
  session: SessionResolver,
  allowedOrigins: string[],
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Extract<AuthMode, { ok: true }> {
  async function viaCookie(request: Request, upgrade: boolean): Promise<Principal | null> {
    const cookie = request.headers.get("cookie") ?? "";
    if (!SESSION_COOKIE.test(cookie)) return null;
    const origin = request.headers.get("origin");
    const safe = request.method === "GET" || request.method === "HEAD";
    // SameSite=Lax is not enough: every *.alxnko.dev host is same-site. An upgrade needs the exact
    // origin (a missing one is NOT fine), a non-GET also needs the custom header (forces a CORS
    // preflight). A plain GET may have no Origin: the response is readable only by the user.
    if (origin !== null && !allowedOrigins.includes(origin)) return null;
    if ((upgrade || !safe) && origin === null) return null;
    if (!upgrade && !safe && request.headers.get("x-mq-csrf") !== "1") return null;
    let resolved;
    try {
      resolved = await session.resolve(cookie, origin);
    } catch {
      throw new AuthUnavailableError("session");
    }
    if (resolved.ok) {
      return {
        sub: resolved.sub,
        sref: resolved.sref,
        authTime: resolved.authTime,
        createdAt: resolved.createdAt,
      };
    }
    if (resolved.reason === "preview") throw new PreviewOnlyError("preview");
    return null;
  }
  return {
    ok: true,
    principal: (request, opts) => viaCookie(request, opts?.upgrade === true),
    async fresh(request) {
      const c = await viaCookie(request, false);
      // authTime is in seconds; `/api/auth/login?fresh=1` (prompt=login) just refreshed it.
      return c &&
        nowSeconds() - c.authTime <= FRESH_AUTH_SECONDS &&
        c.authTime <= nowSeconds() + SKEW_SECONDS
        ? c
        : null;
    },
  };
}

// ---- mode selection ------------------------------------------------------------------------

const ENVIRONMENTS = new Set(["dev", "test", "staging", "production"]);

export function isSynthetic(env: Pick<Env, "ENVIRONMENT" | "ROOM_AUTH">): boolean {
  return env.ROOM_AUTH === "synthetic" && (env.ENVIRONMENT === "dev" || env.ENVIRONMENT === "test");
}

export function resolveAuth(
  env: Pick<Env, "ENVIRONMENT" | "ROOM_AUTH" | "SESSION" | "ALLOWED_ORIGINS">,
): AuthMode {
  const environment = env.ENVIRONMENT ?? "";
  if (isSynthetic(env)) {
    const principal = async (request: Request): Promise<Principal | null> => {
      const header = request.headers.get("authorization") ?? "";
      const sub = header.startsWith("Bearer synthetic:")
        ? header.slice("Bearer synthetic:".length)
        : "";
      return SYNTHETIC_SUB.test(sub)
        ? {
            sub,
            sref: `synthetic:${sub}`,
            authTime: Math.floor(Date.now() / 1000),
            createdAt: Date.now(),
          }
        : null;
    };
    return {
      ok: true,
      principal,
      // Harness stand-in for "signed in again just now".
      fresh: async (request) =>
        request.headers.get("x-synthetic-fresh") === "1" ? principal(request) : null,
    };
  }
  if (env.ROOM_AUTH === "bff" && ENVIRONMENTS.has(environment)) {
    if (!env.SESSION) return { ok: false, reason: "bff auth needs the SESSION binding" };
    const origins = (env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (origins.length === 0) return { ok: false, reason: "bff auth needs ALLOWED_ORIGINS" };
    return createCookieAuth(env.SESSION, origins);
  }
  return { ok: false, reason: `auth mode unavailable for environment "${environment}"` };
}
