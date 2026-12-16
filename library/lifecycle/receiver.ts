import { storageUncertain } from "./jobs";
import { readLimited } from "../body";
import type { D1Like, D1Stmt } from "../d1";
import type { Erasure } from "../erasure";
import { JwksUnavailableError, type JwksSource } from "../bff/jwks";
import { LifecycleTokenError, verifyLogoutToken, verifySecurityEvent } from "./token";

/**
 * Auth lifecycle receivers (WP3 spec 8.2, cloud-library contracts R7/R10/2.10), served only on the
 * dedicated lifecycle host while `LIBRARY_LIFECYCLE_RECEIVER=1` (worker.ts gates both).
 *
 * - `POST /oidc/backchannel-logout`: form `logout_token`. Tombstones the account's sessions created at
 *   or before `(toe + 60) s` (a newer login survives) and opens a durable rooms revoke.
 * - `POST /oidc/security-events`: `application/secevent+jwt`. `account-purged`: `erased_subjects` +
 *   tombstoned sessions + a durable purge job; endpoint verification echoes `state`.
 *
 * One D1 batch per event writes the effects AND the `lifecycle_inbox` row, so a redelivery (same
 * `jti`) answers at once and a crash between two statements cannot leave an event half recorded.
 * Every effect is idempotent, so two copies racing past the inbox read are harmless.
 * An unknown account (no sessions, no `accounts` row) costs two reads and writes no job (R7); a
 * purge still records `erased_subjects` so the sub can never sign in to the library again.
 * Logs and responses carry codes only: never a sub, a token, a key or the reason text.
 */
export interface ReceiverDeps {
  db: D1Like;
  /** Keep an open job even without an account row when storage history is uncertain. */
  textOnly?: boolean;
  storageConflict?: boolean;
  textOnlyReceipt?: string;
  erasure: Erasure;
  issuer: string;
  clientId: string;
  jwks: JwksSource;
  /** ms epoch. */
  now(): number;
  randomHex(bytes: number): string;
  /**
   * Public-library cascade (statements of `eraseStatements`), appended to Phase A so the listings are
   * un-served atomically with the erasure record. `erased_subjects` is keyed, so this is the only moment
   * the cascade is guaranteed the raw sub (the purge job repeats it, idempotently). Absent = public library off.
   */
  publicErase?(sub: string, now: number): Promise<D1Stmt[]>;
  /** Runs after the response: the durable job is already written, the cron resumes it on failure. */
  kick(sub: string, kind: "purge" | "revoke"): void;
}

const MAX_BODY = 8192;
const SESSION_SKEW_S = 60;
const NO_STORE = { "cache-control": "no-store" } as const;

const respond = (status: number, body?: unknown): Response =>
  body === undefined
    ? new Response(null, { status, headers: NO_STORE })
    : Response.json(body, { status, headers: NO_STORE });

const log = (line: string): void =>
  // oxlint-disable-next-line no-console -- reject codes only (spec I8); needed to debug a failing delivery
  console.log(line);

type Verified<T> = { ok: true; value: T } | { ok: false; response: Response };

/** Shared pre-verify gate: no Origin (a browser cannot be the sender), bounded body. */
async function readBody(request: Request): Promise<Verified<string>> {
  if (request.headers.has("origin")) return { ok: false, response: respond(403) };
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d{1,15}$/.test(length))
    return { ok: false, response: respond(400, { error: "invalid_request" }) };
  if (Number(length ?? 0) > MAX_BODY) return { ok: false, response: respond(413) };
  const bytes = await readLimited(request, MAX_BODY);
  if (!bytes) return { ok: false, response: respond(413) };
  return { ok: true, value: new TextDecoder().decode(bytes) };
}

const seen = async (d: ReceiverDeps, jti: string): Promise<boolean> =>
  (await d.db.prepare("SELECT 1 AS x FROM lifecycle_inbox WHERE jti = ?").bind(jti).first()) !==
  null;

const stmt = (d: ReceiverDeps, sql: string, ...values: unknown[]): D1Stmt =>
  d.db.prepare(sql).bind(...values);

/** Has this library ever seen the account? (R7: every Meowerse logout and purge reaches every recipient.) */
const KNOWN = `(EXISTS(SELECT 1 FROM sessions WHERE sub = ?1) OR EXISTS(SELECT 1 FROM accounts WHERE sub = ?1)
  OR EXISTS(SELECT 1 FROM pub_publishers WHERE sub = ?1) OR EXISTS(SELECT 1 FROM pub_listings WHERE publisher_sub = ?1))`;
/** A revoke still open for the account must be raised by a later one even when its sessions are already gone. */
const KNOWN_OR_OPEN = `(${KNOWN} OR EXISTS(SELECT 1 FROM lifecycle_revokes WHERE sub = ?1))`;

/** Maps a verify failure to the answer Auth's outbox understands; an Auth/JWKS outage is a retryable 503. */
function failure(e: unknown, bcl: boolean): Response {
  if (e instanceof JwksUnavailableError) return respond(503);
  if (e instanceof LifecycleTokenError) {
    log(`${bcl ? "bcl" : "set"}_reject ${e.code}`);
    return bcl
      ? respond(400, { error: "invalid_request" })
      : respond(400, { err: e.code, description: "invalid security event token" });
  }
  throw e;
}

export async function handleLogout(request: Request, d: ReceiverDeps): Promise<Response> {
  const body = await readBody(request);
  if (!body.ok) return body.response;
  const tokens = new URLSearchParams(body.value).getAll("logout_token");
  if (
    !(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded") ||
    tokens.length !== 1
  ) {
    log("bcl_reject shape");
    return respond(400, { error: "invalid_request" });
  }
  let event: { sub: string; jti: string; toe: number };
  try {
    event = await verifyLogoutToken(tokens[0] as string, {
      issuer: d.issuer,
      clientId: d.clientId,
      jwks: d.jwks,
      now: Math.floor(d.now() / 1000),
    });
  } catch (e) {
    return failure(e, true);
  }
  if (await seen(d, event.jti)) return respond(200);
  // R10. `toe` is Auth's clock; never below 0 (rooms refuse a negative cutoff on every retry).
  const cut = Math.max(0, (event.toe + SESSION_SKEW_S) * 1000);
  const now = d.now();
  await d.db.batch([
    // First: "known" is read before the sessions below are deleted. `revoked_before` only grows.
    stmt(
      d,
      `INSERT INTO lifecycle_revokes (sub, revoked_before, created_at) SELECT ?1, ?2, ?3
         WHERE ${KNOWN_OR_OPEN} AND NOT EXISTS(SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?4)))
       ON CONFLICT(sub) DO UPDATE SET revoked_before = excluded.revoked_before, done_at = NULL, attempts = 0,
           next_at = 0, parked_at = NULL
         WHERE excluded.revoked_before > lifecycle_revokes.revoked_before`,
      event.sub,
      cut,
      now,
      await d.erasure.lookup(event.sub),
    ),
    // Tombstone, never delete (R10 as amended): the next request answers 401 SESSION_ENDED, and 410 once a
    // purge arrives (before or after this event). A newer login (created after the cutoff) survives.
    stmt(
      d,
      "UPDATE sessions SET revoked_at = ?3, refresh_enc = '' WHERE sub = ?1 AND created_at <= ?2 AND revoked_at IS NULL",
      event.sub,
      cut,
      now,
    ),
    stmt(
      d,
      "INSERT OR IGNORE INTO lifecycle_inbox (jti, kind, received_at) VALUES (?, 'logout', ?)",
      event.jti,
      now,
    ),
  ]);
  d.kick(event.sub, "revoke");
  return respond(200);
}

export async function handleEvent(request: Request, d: ReceiverDeps): Promise<Response> {
  const body = await readBody(request);
  if (!body.ok) return body.response;
  if (!(request.headers.get("content-type") ?? "").startsWith("application/secevent+jwt")) {
    log("set_reject shape");
    return respond(400, { err: "invalid_request", description: "invalid security event token" });
  }
  let event;
  try {
    event = await verifySecurityEvent(body.value.trim(), {
      issuer: d.issuer,
      clientId: d.clientId,
      jwks: d.jwks,
      now: Math.floor(d.now() / 1000),
    });
  } catch (e) {
    return failure(e, false);
  }
  if (event.kind === "verify") return respond(202, { state: event.state }); // no D1 write
  if (event.kind === "unknown") {
    log("lifecycle_unknown_event");
    return respond(202, {});
  }
  if (await seen(d, event.jti)) return respond(202, {});
  const now = d.now();
  const { sub } = event;
  const needsPurge = d.textOnly ? `${KNOWN} OR ${storageUncertain("?4")}` : KNOWN;
  await d.db.batch([
    // A purge for an account whose job finished reopens it (a D1 restore may have brought data back).
    stmt(
      d,
      "UPDATE lifecycle_jobs SET phase = 'r2', cursor = NULL, created_at = ?2, updated_at = ?2, attempts = 0, next_at = 0, parked_at = NULL WHERE sub = ?1 AND kind = 'purge' AND phase = 'done'",
      sub,
      now,
    ),
    stmt(
      d,
      `INSERT OR IGNORE INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at)
         SELECT ?2, 'purge', ?1, 'r2', NULL, ?3, ?3 WHERE ${needsPurge}`,
      sub,
      `job_${d.randomHex(16)}`,
      now,
      ...(d.textOnly ? [d.storageConflict ? "" : (d.textOnlyReceipt ?? "")] : []),
    ),
    stmt(
      d,
      "INSERT OR IGNORE INTO erased_subjects (sub, erased_at) VALUES (?, ?)",
      await d.erasure.record(sub),
      now,
    ),
    // R9: tombstone, never delete, so the next request answers 410 ACCOUNT_GONE.
    stmt(d, "UPDATE sessions SET revoked_at = ?, refresh_enc = '' WHERE sub = ?", now, sub),
    // A text-only deployment cannot create pins. Keep unexpected rows as evidence until R2 is reconciled.
    ...(d.textOnly ? [] : [stmt(d, "DELETE FROM room_pins WHERE sub = ?", sub)]),
    // Phase A removes the publisher. Preserve evidence of an unexpected media balance atomically.
    ...(d.textOnly
      ? [
          stmt(
            d,
            "INSERT OR IGNORE INTO state (k,v) SELECT 'r2_used','1' FROM pub_publishers WHERE sub = ? AND media_bytes <> 0",
            sub,
          ),
        ]
      : []),
    ...((await d.publicErase?.(sub, now)) ?? []),
    stmt(
      d,
      "INSERT OR IGNORE INTO lifecycle_inbox (jti, kind, received_at) VALUES (?, 'purge', ?)",
      event.jti,
      now,
    ),
  ]);
  d.kick(sub, "purge");
  return respond(202, {});
}
