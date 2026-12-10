import { apiBase } from "./config";

/**
 * The host's identity is the BFF session: an HttpOnly cookie the page never reads, so there is no
 * token in JavaScript. This module only asks who is signed in (`GET /api/auth/session`) and sends
 * the browser to the library's login. Displays never sign in.
 */
export interface AuthSession {
  sub: string;
  /** Synthetic (test build) credentials only; empty for a real cookie session. */
  headers(fresh?: boolean): Record<string, string>;
}

let session: AuthSession | null = null;

export function currentAuth(): AuthSession | null {
  return session;
}

/** Local state only. Ending the server session is `POST /api/auth/logout` (library sign-out). */
export function signOut(): void {
  session = null;
  void fetch(`${apiBase()}/api/auth/logout`, {
    method: "POST",
    headers: { "x-mq-csrf": "1" },
    credentials: "same-origin",
  }).catch(() => undefined); // offline: the server session ends by expiry or the next sign-out
}

/** Test-build only: folded away (with its caller) in a normal build. */
export function signInSynthetic(sub: string): AuthSession {
  if (!__MQ_SYNTHETIC__) throw new Error("synthetic sign-in is not available");
  session = {
    sub,
    headers: (fresh = false) => ({
      authorization: `Bearer synthetic:${sub}`,
      ...(fresh ? { "x-synthetic-fresh": "1" } : {}),
    }),
  };
  return session;
}

/** Who is signed in, from the server. `null` when signed out, outside the preview gate, or offline. */
export async function loadSession(): Promise<AuthSession | null> {
  if (session) return session;
  try {
    const response = await fetch(`${apiBase()}/api/auth/session`, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { sub?: unknown };
    if (typeof body.sub !== "string") return null;
    session = { sub: body.sub, headers: () => ({}) };
    return session;
  } catch {
    return null;
  }
}

/**
 * Top-level redirect to the library login. `fresh` forces a new password entry (Auth `prompt=login`):
 * the owner's recovery and the owner seat's rebind need a login from the last five minutes.
 */
export function login(returnTo: string, fresh = false): void {
  const query = new URLSearchParams({ return: returnTo });
  if (fresh) query.set("fresh", "1");
  location.assign(`${apiBase()}/api/auth/login?${query.toString()}`);
}

export interface SignInIntent {
  /** What to do once the user is back (survives the redirect in sessionStorage). */
  after: "connect" | "recover";
  roomId?: string;
  /** The local quiz the host had selected, so the upload step survives the redirect. */
  quizId?: string;
}

const INTENT_KEY = "meowquiz:signin-intent";

export function beginSignIn(intent: SignInIntent, fresh = false): void {
  try {
    sessionStorage.setItem(INTENT_KEY, JSON.stringify(intent));
  } catch {
    // blocked storage: the user lands back on the page and opens the connect screen again
  }
  login(location.pathname, fresh);
}

/**
 * Cheap and synchronous: does this page load follow a sign-in WE started? Normal offline startup
 * never touches the network.
 */
export function isSignInReturn(): boolean {
  try {
    return sessionStorage.getItem(INTENT_KEY) !== null;
  } catch {
    return false;
  }
}

/** Once on startup after `isSignInReturn()`: the intent to resume, or `"failed"` (denied, aborted, offline). */
export async function completeSignIn(): Promise<SignInIntent | "failed" | null> {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(INTENT_KEY);
    sessionStorage.removeItem(INTENT_KEY);
  } catch {
    return null;
  }
  const query = new URLSearchParams(location.search);
  const failed = query.has("auth") || query.get("preview") === "denied";
  if (failed) history.replaceState(null, "", location.pathname);
  if (!raw) return null;
  if (failed || !(await loadSession())) return "failed";
  try {
    return JSON.parse(raw) as SignInIntent;
  } catch {
    return "failed";
  }
}
