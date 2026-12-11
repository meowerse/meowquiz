import { b64urlDecode } from "../bff/crypto";
import type { JwksSource } from "../bff/jwks";

/**
 * Receiver-side validators for the Auth lifecycle tokens (WP3 spec 3): the OIDC Back-Channel Logout
 * token and the RFC 8417 security event token. One class per validator (I3): `typ` is checked
 * case-sensitively. Port of `@meowerse/auth` `verifyLogoutToken` / `verifySecurityEvent`; constants
 * from `packages/auth-shared/src/lifecycle.ts`. The first failure throws `LifecycleTokenError`.
 */
export type LifecycleErrorCode =
  | "invalid_request"
  | "invalid_key"
  | "invalid_issuer"
  | "invalid_audience";

export class LifecycleTokenError extends Error {
  readonly code: LifecycleErrorCode;
  constructor(code: LifecycleErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface VerifyOpts {
  issuer: string;
  clientId: string;
  jwks: JwksSource;
  /** Unix seconds. */
  now: number;
}

export type SecurityEvent =
  | { kind: "purge"; sub: string; jti: string; toe: number }
  | { kind: "verify"; state: string; jti: string }
  | { kind: "unknown"; jti: string };

const TYP = { logout: "logout+jwt", set: "secevent+jwt" } as const;
const EVT = {
  bcl: "http://schemas.openid.net/event/backchannel-logout",
  purged: "https://schemas.openid.net/secevent/risc/event-type/account-purged",
  verify: "https://schemas.openid.net/secevent/ssf/event-type/verification",
} as const;
const MAX_LIFETIME = 300;
const SKEW = 60;
const EVENT_ID = /^evt_[0-9a-f]{32}$/;
const SUB = /^acct_[A-Za-z0-9_-]{6,64}$/;
const STATE = /^[A-Za-z0-9_-]{22,64}$/;
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_HEADER = ["crit", "jku", "jwk", "x5u", "x5c", "b64"];
const FORBIDDEN_CLAIMS = ["nonce", "token_use", "azp", "at_hash", "sid"];

const bad = (message: string) => new LifecycleTokenError("invalid_request", message);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const text = new TextDecoder();

function json(segment: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text.decode(b64urlDecode(segment)));
  } catch {
    throw bad(`${what} is not JSON`);
  }
  if (!isObj(value)) throw bad(`${what} is not an object`);
  return value;
}

/** Spec 3 steps 1-9, shared by both classes. A JWKS outage throws `JwksUnavailableError` (the caller answers 503). */
async function verifyJws(
  token: string,
  typ: string,
  o: VerifyOpts,
): Promise<Record<string, unknown>> {
  if (typeof token !== "string" || token.length > 4096) throw bad("token shape");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => SEGMENT.test(p))) throw bad("token shape");
  const [h, p, s] = parts as [string, string, string];
  const header = json(h, "header");
  if (header["alg"] !== "ES256" || header["typ"] !== typ) throw bad("alg or typ");
  if (typeof header["kid"] !== "string" || header["kid"] === "") throw bad("kid");
  if (FORBIDDEN_HEADER.some((k) => k in header)) throw bad("forbidden header");

  const jwk = await o.jwks.key(header["kid"]);
  if (!jwk) throw new LifecycleTokenError("invalid_key", "unknown kid");
  let ok = false;
  try {
    const sig = b64urlDecode(s);
    if (sig.length === 64) {
      const key = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      ok = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        sig,
        new TextEncoder().encode(`${h}.${p}`),
      );
    }
  } catch {
    ok = false;
  }
  if (!ok) throw new LifecycleTokenError("invalid_key", "signature");

  const payload = json(p, "payload");
  if (payload["iss"] !== o.issuer) throw new LifecycleTokenError("invalid_issuer", "iss");
  if (typeof payload["aud"] !== "string" || payload["aud"] !== o.clientId)
    throw new LifecycleTokenError("invalid_audience", "aud");

  const { iat, exp, nbf, jti, toe, events } = payload;
  if (!isInt(iat) || iat > o.now + SKEW) throw bad("iat");
  if (!isInt(exp) || o.now > exp + SKEW) throw bad("exp");
  if (exp <= iat || exp - iat > MAX_LIFETIME) throw bad("lifetime");
  if (nbf !== undefined && (!isInt(nbf) || nbf > o.now + SKEW)) throw bad("nbf");
  if (typeof jti !== "string" || !EVENT_ID.test(jti)) throw bad("jti");
  if (!isInt(toe) || toe > iat + SKEW) throw bad("toe");
  if (!isObj(events) || Object.keys(events).length !== 1 || !isObj(Object.values(events)[0]))
    throw bad("events");
  if (FORBIDDEN_CLAIMS.some((k) => k in payload)) throw bad("forbidden claim");
  return payload;
}

/** Account-wide logout (no `sid`). */
export async function verifyLogoutToken(
  token: string,
  o: VerifyOpts,
): Promise<{ sub: string; jti: string; toe: number }> {
  const payload = await verifyJws(token, TYP.logout, o);
  const event = (payload["events"] as Record<string, unknown>)[EVT.bcl];
  if (!isObj(event) || Object.keys(event).length !== 0) throw bad("event");
  const sub = payload["sub"];
  if (typeof sub !== "string" || !SUB.test(sub) || "sub_id" in payload) throw bad("sub");
  return { sub, jti: payload["jti"] as string, toe: payload["toe"] as number };
}

/** Account-purged, endpoint verification, or an ignorable unknown single event. */
export async function verifySecurityEvent(token: string, o: VerifyOpts): Promise<SecurityEvent> {
  const payload = await verifyJws(token, TYP.set, o);
  if ("sub" in payload) throw bad("sub");
  const jti = payload["jti"] as string;
  const [type, event] = Object.entries(
    payload["events"] as Record<string, Record<string, unknown>>,
  )[0] as [string, Record<string, unknown>];
  const subId = payload["sub_id"];
  if (type === EVT.purged) {
    if (
      !isObj(subId) ||
      subId["format"] !== "iss_sub" ||
      subId["iss"] !== o.issuer ||
      typeof subId["sub"] !== "string" ||
      !SUB.test(subId["sub"]) ||
      Object.keys(event).length !== 0
    )
      throw bad("sub_id");
    return { kind: "purge", sub: subId["sub"], jti, toe: payload["toe"] as number };
  }
  if (type === EVT.verify) {
    if (!isObj(subId) || subId["format"] !== "opaque" || subId["id"] !== o.clientId)
      throw bad("sub_id");
    if (typeof event["state"] !== "string" || !STATE.test(event["state"])) throw bad("state");
    return { kind: "verify", state: event["state"], jti };
  }
  return { kind: "unknown", jti };
}
