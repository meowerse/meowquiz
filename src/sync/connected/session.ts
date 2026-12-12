import type { StorageAdapter } from "../../contracts/storage";
import { fetchSession, postLogout } from "../../services/library-api";
import {
  bootSession,
  finishSignOut,
  readDevice,
  settlePendingLogout,
} from "../../services/library-spaces";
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

const closers = new Set<() => void>();
/** Bumped on every sign-out so a `loadSession` that was in flight cannot repopulate the cleared session. */
let generation = 0;

/**
 * Room sockets register here so a sign-out closes them at once. shortcut: only /remote registers,
 * so on other pages a socket ends at its next server-side `check` (bounded by the 60 s cache);
 * register the operator's links too if that window matters.
 */
export function onSignOut(close: () => void): () => void {
  closers.add(close);
  return () => closers.delete(close);
}

/** Forget the signed-in identity locally and close room sockets. The server side is `finishSignOut`. */
export function forgetSession(): void {
  generation += 1;
  session = null;
  for (const close of closers) close();
}

/**
 * Sign-out when the library shell is NOT mounted (library off, or no account space): `root` is the
 * real root storage here. Under the shell the Online panel calls the shell's own sign-out
 * (`requestSignOut`), which locks the right space and stops sync.
 */
export async function signOut(root: StorageAdapter): Promise<void> {
  await finishSignOut(root, undefined, (await readDevice(root)).active, "lock", forgetSession);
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

/**
 * Who is signed in, from the server. `null` when signed out, outside the preview gate or offline.
 * Shares the library's boot rule (I-4): a queued logout is finished first and, while it is still
 * pending, the live cookie counts as signed out.
 */
export async function loadSession(root: StorageAdapter): Promise<AuthSession | null> {
  if (session) return session;
  const started = generation;
  const boot = await bootSession(root, postLogout, fetchSession);
  if (boot.session.state !== "in" || started !== generation) return null;
  session = { sub: boot.session.sub, headers: () => ({}) };
  return session;
}

/**
 * Top-level redirect to the library login. `fresh` forces a new password entry (Auth `prompt=login`):
 * the owner's recovery and the owner seat's rebind need a login from the last five minutes.
 */
export async function login(
  root: StorageAdapter,
  returnTo: string,
  fresh = false,
): Promise<boolean> {
  // A queued logout is sent first, or it would end the session this sign-in creates. False = not settled, stay here.
  if (!(await settlePendingLogout(root))) return false;
  const query = new URLSearchParams({ return: returnTo });
  if (fresh) query.set("fresh", "1");
  location.assign(`${apiBase()}/api/auth/login?${query.toString()}`);
  return true;
}

/** How a sign-in return ends: an intent to resume, `failed` (aborted, offline), `denied` (not on the preview allowlist) or nothing. */
export type SignInReturn = SignInIntent | "failed" | "denied" | null;

export interface SignInIntent {
  /** What to do once the user is back (survives the redirect in sessionStorage). */
  after: "connect" | "recover";
  roomId?: string;
  /** The local quiz the host had selected, so the upload step survives the redirect. */
  quizId?: string;
}

const INTENT_KEY = "meowquiz:signin-intent";

export function beginSignIn(
  root: StorageAdapter,
  intent: SignInIntent,
  fresh = false,
): Promise<boolean> {
  try {
    sessionStorage.setItem(INTENT_KEY, JSON.stringify(intent));
  } catch {
    // blocked storage: the user lands back on the page and opens the connect screen again
  }
  return login(root, location.pathname, fresh);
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

/** Once on startup after `isSignInReturn()`: the intent to resume, or `"failed"`/`"denied"`. */
export async function completeSignIn(root: StorageAdapter): Promise<SignInReturn> {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(INTENT_KEY);
    sessionStorage.removeItem(INTENT_KEY);
  } catch {
    return null;
  }
  const query = new URLSearchParams(location.search);
  const denied = query.get("preview") === "denied";
  const failed = query.has("auth") || denied;
  if (failed) history.replaceState(history.state, "", location.pathname);
  if (!raw) return null;
  if (denied) return "denied";
  if (failed || !(await loadSession(root))) return "failed";
  try {
    return JSON.parse(raw) as SignInIntent;
  } catch {
    return "failed";
  }
}
