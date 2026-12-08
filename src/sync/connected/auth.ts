import { OIDC } from "./config";
import { TX_KEY } from "./return";

/**
 * Meowerse sign-in for the HOST only (displays never sign in). Public PKCE client: the code is
 * redeemed straight from the browser and tokens live in memory, never in storage, so a reload
 * means signing in again (access tokens last 15 minutes anyway). DECISION REQUIRED (owner): the
 * roadmap says PKCE+BFF; this is the smallest working version of it.
 */
export interface AuthSession {
  sub: string;
  accessToken: string;
  /** Present after a `prompt=login` round trip: proof of authentication within the last minutes. */
  idToken: string | null;
  headers(fresh?: boolean): Record<string, string>;
}

let session: AuthSession | null = null;

export function currentAuth(): AuthSession | null {
  return session;
}

export function signOut(): void {
  session = null;
}

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const rand = (n: number): string => b64(crypto.getRandomValues(new Uint8Array(n)));

function decodeClaims(jwt: string): Record<string, unknown> | null {
  try {
    const body = (jwt.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const json = new TextDecoder().decode(
      Uint8Array.from(atob(body + "=".repeat((4 - (body.length % 4)) % 4)), (c) => c.charCodeAt(0)),
    );
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function make(sub: string, accessToken: string, idToken: string | null): AuthSession {
  return {
    sub,
    accessToken,
    idToken,
    headers: (fresh = false) => ({
      authorization: `Bearer ${accessToken}`,
      ...(fresh && idToken ? { "x-id-token": idToken } : {}),
      ...(fresh && __MQ_SYNTHETIC__ ? { "x-synthetic-fresh": "1" } : {}),
    }),
  };
}

/** Test-build only: folded away (with its caller) in a normal build. */
export function signInSynthetic(sub: string): AuthSession {
  if (!__MQ_SYNTHETIC__) throw new Error("synthetic sign-in is not available");
  session = make(sub, `synthetic:${sub}`, null);
  return session;
}

export interface SignInIntent {
  /** What to do once the user is back (survives the redirect in sessionStorage). */
  after: "connect" | "recover";
  roomId?: string;
  /** The local quiz the host had selected, so the upload step survives the redirect. */
  quizId?: string;
}

/** Redirects to Meowerse Auth. `fresh` forces a new password entry (`prompt=login`). */
export async function beginSignIn(intent: SignInIntent, fresh = false): Promise<void> {
  const verifier = rand(32);
  const state = rand(16);
  const nonce = rand(16);
  const challenge = b64(
    new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))),
  );
  const url = new URL(`${OIDC.issuer}/authorize`);
  const params: Record<string, string> = {
    response_type: "code",
    client_id: OIDC.clientId,
    redirect_uri: `${location.origin}/`,
    scope: "openid",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(fresh ? { prompt: "login", max_age: "0" } : {}),
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  sessionStorage.setItem(TX_KEY, JSON.stringify({ verifier, state, nonce, intent }));
  location.assign(url.toString());
}

/**
 * Call once on startup. Returns the intent when this page load is an OAuth return, else null.
 * The URL is cleaned either way so a reload never replays the code.
 */
export async function completeSignIn(): Promise<SignInIntent | "failed" | null> {
  const query = new URLSearchParams(location.search);
  if (!query.has("code") && !query.has("error")) return null;
  const raw = sessionStorage.getItem(TX_KEY);
  sessionStorage.removeItem(TX_KEY);
  history.replaceState(null, "", location.pathname);
  if (!raw) return "failed";
  const tx = JSON.parse(raw) as {
    verifier: string;
    state: string;
    nonce: string;
    intent: SignInIntent;
  };
  const code = query.get("code");
  // RFC 9207 mix-up defence: the response must name the issuer we sent the user to.
  if (!code || query.get("state") !== tx.state || query.get("iss") !== OIDC.issuer) return "failed";
  try {
    const response = await fetch(`${OIDC.issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: tx.verifier,
        client_id: OIDC.clientId,
        redirect_uri: `${location.origin}/`,
      }).toString(),
    });
    const tokens = (await response.json()) as { access_token?: string; id_token?: string };
    // The id_token came straight from the token endpoint over TLS (OIDC Core 3.1.3.7), so its
    // signature is not re-checked here; the room Worker verifies both tokens in full.
    const claims = tokens.id_token ? decodeClaims(tokens.id_token) : null;
    if (
      !tokens.access_token ||
      !tokens.id_token ||
      !claims ||
      claims["nonce"] !== tx.nonce ||
      claims["iss"] !== OIDC.issuer ||
      claims["aud"] !== OIDC.clientId ||
      typeof claims["sub"] !== "string"
    ) {
      return "failed";
    }
    session = make(claims["sub"], tokens.access_token, tokens.id_token);
    return tx.intent;
  } catch {
    return "failed";
  }
}
