import type { ErrorCode } from "../protocol";
import { randomB64, sha256Text, type Keyring } from "./crypto";
import * as oidc from "./oidc";
import type { SessionRow, SessionStore } from "./session-store";

export const COOKIE = "__Host-mq_sid";
export const txCookie = (state: string): string => `__Host-mq_tx_${state.slice(0, 16)}`;
const DAY = 86_400_000;
export const IDLE_MS = 14 * DAY;
export const ABS_MS = 30 * DAY;
const ACCESS_MS = 15 * 60_000;
/** Auth unreachable: keep serving on the current session this long past `at_exp` (spec 2.3). */
export const GRACE_MS = 15 * 60_000;
const LEASE_MS = 10_000;

export interface BffDeps {
  store: SessionStore;
  cfg: oidc.OidcCfg;
  oidc: oidc.OidcDeps;
  keyring: Keyring;
  /** The one exact browser origin (CSRF) and the redirect base, never derived from the request. */
  appOrigin: string;
  now(): number;
  waitUntil(promise: Promise<unknown>): void;
  /** `BFF_FORCE_REFRESH_BEFORE` (ms): sessions last refreshed before this must refresh at Auth first. */
  forceRefreshBefore: number;
  /** Preview gate (`PREVIEW_MODE`/`PREVIEW_ALLOWLIST`). Fails closed: see `previewGate`. */
  previewAllows(sub: string): boolean;
}

/**
 * The one preview gate. `open` lets everyone in; `allowlist` only the listed subs; a missing,
 * empty or unknown mode is `closed` (nobody), and an empty allowlist is nobody too.
 */
export function previewGate(mode: string | undefined, allowlist: string | undefined) {
  const subs = new Set(
    (allowlist ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  );
  return (sub: string): boolean => mode === "open" || (mode === "allowlist" && subs.has(sub));
}

export type Resolved =
  | {
      ok: true;
      sub: string;
      authTime: number;
      createdAt: number;
      expiresAt: number;
      /** `id_hash` of the cookie id: one-way, handed only to the rooms Worker over the service binding. */
      sref: string;
      /**
       * Served from the library-side grace (Auth was unreachable at refresh time): NOT a fresh
       * verification. The rooms Worker must not treat it as proof (O2 bounds the room's grace).
       */
      graced?: true;
    }
  | {
      ok: false;
      code: Extract<
        ErrorCode,
        "UNAUTHORIZED" | "SESSION_ENDED" | "ACCOUNT_GONE" | "RETRY_LATER" | "PREVIEW_ONLY"
      >;
      /** RETRY_LATER only: a post-restore refresh was mandatory (no grace), so callers must fail closed. */
      forced?: true;
    };

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

/** Same-site is NOT same-origin here: cookie-authenticated non-GETs need the exact Origin and a custom header. */
export function csrfOk(request: Request, appOrigin: string): boolean {
  return request.headers.get("origin") === appOrigin && request.headers.get("x-mq-csrf") === "1";
}

export function sessionCookie(id: string, remainingMs: number): string {
  return `${COOKIE}=${id}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.max(0, Math.floor(remainingMs / 1000))}`;
}
export const expireCookie = (name: string): string =>
  `${name}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;

export async function createSession(
  d: BffDeps,
  claims: oidc.IdClaims,
  refreshToken: string,
  expiresInSeconds: number,
): Promise<{ id: string; remainingMs: number }> {
  const id = randomB64(32);
  const now = d.now();
  await d.store.create({
    id_hash: await sha256Text(id),
    sub: claims.sub,
    created_at: now,
    last_seen: now,
    idle_exp: now + IDLE_MS,
    abs_exp: now + ABS_MS,
    auth_time: claims.authTime,
    refresh_enc: await d.keyring.encrypt(refreshToken),
    refresh_gen: 0,
    refresh_lease_until: null,
    at_exp: now + expiresInSeconds * 1000,
    revoked_at: null,
  });
  return { id, remainingMs: ABS_MS };
}

/**
 * Cookie -> session. When the access window is over, ONE request (the lease holder) presents the
 * refresh token at Auth inside `waitUntil` and the request awaits it, so a client disconnect cannot
 * cancel a rotation half way (R8). A lease-less request never presents a token: a second
 * presentation is reuse and Auth would revoke the whole family (F8).
 */
export async function resolveSession(d: BffDeps, cookieHeader: string | null): Promise<Resolved> {
  const id = readCookie(cookieHeader, COOKIE);
  if (!id || id.length > 64) return { ok: false, code: "UNAUTHORIZED" };
  return resolveById(d, await sha256Text(id));
}

/**
 * The same resolution keyed by `sref` (= `id_hash`): the rooms `check` RPC has no cookie. A check
 * is not user activity: `touch: false` leaves the idle timeout alone, so a socket-only game
 * cannot keep an otherwise idle session alive forever.
 */
export async function resolveById(
  d: BffDeps,
  idHash: string,
  { touch = true }: { touch?: boolean } = {},
): Promise<Resolved> {
  let row = await d.store.get(idHash);
  if (!row) return { ok: false, code: "UNAUTHORIZED" };
  const now = d.now();
  if (row.revoked_at !== null)
    return {
      ok: false,
      code: (await d.store.isErased(row.sub)) ? "ACCOUNT_GONE" : "SESSION_ENDED",
    };
  if (await d.store.isErased(row.sub)) return { ok: false, code: "ACCOUNT_GONE" };
  if (now > row.abs_exp || now > row.idle_exp) return { ok: false, code: "SESSION_ENDED" };
  // Re-checked on every resolution so shrinking the list ends existing sessions, and before any refresh.
  if (!d.previewAllows(row.sub)) return { ok: false, code: "PREVIEW_ONLY" };

  const forced = row.at_exp - ACCESS_MS < d.forceRefreshBefore;
  let graced = false;
  if (now > row.at_exp || forced) {
    const outcome = await refreshSession(d, row, idHash, now);
    if (outcome.kind === "ended") return { ok: false, code: "SESSION_ENDED" };
    if (outcome.kind === "retry") {
      // Auth unreachable or busy: serve within the grace window, unless a post-restore refresh is mandatory.
      if (forced) return { ok: false, code: "RETRY_LATER", forced: true };
      if (now > row.at_exp + GRACE_MS) return { ok: false, code: "RETRY_LATER" };
      graced = true;
    } else {
      row = outcome.row;
    }
  }
  if (touch) d.waitUntil(d.store.touch(idHash, now, IDLE_MS));
  return {
    ok: true,
    sub: row.sub,
    authTime: row.auth_time,
    createdAt: row.created_at,
    expiresAt: row.abs_exp,
    sref: idHash,
    ...(graced ? { graced: true as const } : {}),
  };
}

type RefreshOutcome = { kind: "ok"; row: SessionRow } | { kind: "retry" } | { kind: "ended" };

async function refreshSession(
  d: BffDeps,
  row: SessionRow,
  idHash: string,
  now: number,
): Promise<RefreshOutcome> {
  if (!(await d.store.takeLease(idHash, now, LEASE_MS))) {
    // Lost the lease: look again once. A moved `at_exp` means the holder already finished.
    const again = await d.store.get(idHash);
    if (!again || again.revoked_at !== null) return { kind: "ended" };
    // After a restore the pre-restore row is not proof of anything: the loser serves only a row the
    // holder has actually refreshed (past `forceRefreshBefore`), else it fails closed like the holder.
    const refreshed = again.at_exp - ACCESS_MS >= d.forceRefreshBefore;
    return again.at_exp > now && refreshed ? { kind: "ok", row: again } : { kind: "retry" };
  }
  const work = (async (): Promise<RefreshOutcome> => {
    const token = await d.keyring.decrypt(row.refresh_enc);
    if (!token) {
      await d.store.revoke(idHash, now);
      return { kind: "ended" };
    }
    const result = await oidc.refresh(d.cfg, d.oidc, token);
    if (result.kind === "invalid_grant") {
      await d.store.revoke(idHash, now);
      return { kind: "ended" };
    }
    if (result.kind === "unavailable") {
      await d.store.releaseLease(idHash);
      return { kind: "retry" };
    }
    const next = result.tokens.refreshToken
      ? await d.keyring.encrypt(result.tokens.refreshToken)
      : row.refresh_enc;
    const atExp = now + result.tokens.expiresIn * 1000;
    // Rotation crashed after this point is fail-closed: the next presentation of the spent token revokes the family.
    await d.store.persistRefresh(idHash, row.refresh_gen, next, atExp);
    return {
      kind: "ok",
      row: { ...row, refresh_enc: next, at_exp: atExp, refresh_gen: row.refresh_gen + 1 },
    };
  })();
  d.waitUntil(work.then(noop, noop));
  return work;
}

function noop(): void {
  return undefined;
}

export async function logout(d: BffDeps, cookieHeader: string | null): Promise<void> {
  const id = readCookie(cookieHeader, COOKIE);
  if (!id || id.length > 64) return;
  const idHash = await sha256Text(id);
  const row = await d.store.get(idHash);
  if (!row) return;
  await d.store.delete(idHash);
  const token = row.revoked_at === null ? await d.keyring.decrypt(row.refresh_enc) : null;
  if (token && !(await oidc.revoke(d.cfg, d.oidc, token))) {
    await d.store.queueRevocation(idHash, row.refresh_enc, d.now());
  }
}

/** Cron: retry revocations that failed while Auth was down. */
export async function retryRevocations(
  d: BffDeps,
  budget: { take(n?: number): boolean } = { take: () => true },
): Promise<number> {
  // 1 select + (1 fetch + 1 write) per item, so at most 10 items cost 21 subrequests.
  if (!budget.take()) return 0;
  const due = await d.store.dueRevocations(d.now(), 10);
  let n = 0;
  for (const item of due) {
    if (!budget.take(2)) break;
    n += 1;
    const token = await d.keyring.decrypt(item.refresh_enc);
    if (!token || (await oidc.revoke(d.cfg, d.oidc, token))) await d.store.revocationDone(item.id);
    else await d.store.revocationFailed(item.id, item.attempts, d.now());
  }
  return n;
}
