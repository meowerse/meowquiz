import { Hono, type Context } from "hono";
import { readLimited } from "./body";
import { r2Blob } from "./blob";
import { createKeyring, type Keyring } from "./bff/crypto";
import { createJwksSource, type JwksSource } from "./bff/oidc";
import { authRoutes } from "./bff/routes";
import {
  csrfOk,
  previewGate,
  resolveById,
  resolveSession,
  retryRevocations,
  type BffDeps,
} from "./bff/session";
import { SessionStore } from "./bff/session-store";
import { Library, type Failure, type Outcome } from "./core";
import type { Env } from "./env";
import { Budget, runLifecycleJobs, runPurge, runRevoke, type JobDeps } from "./lifecycle/jobs";
import { handleEvent, handleLogout, type ReceiverDeps } from "./lifecycle/receiver";
import { STATUS, Uid } from "./protocol";
import { LibraryStore } from "./store-d1";

export interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}

const NO_STORE = { "cache-control": "private, no-store" } as const;
const keyrings = new Map<string, Promise<Keyring | null>>();
const jwksSources = new Map<string, JwksSource>();

/** Everything a request needs, or null when the Worker is not configured (fail closed, 503). */
export async function buildBff(env: Env, ctx: Ctx): Promise<BffDeps | null> {
  const issuer = (env.AUTH_ISSUER ?? "").replace(/\/$/, "");
  if (
    !issuer.startsWith("https://") ||
    !env.OIDC_CLIENT_ID ||
    !env.OIDC_CLIENT_SECRET ||
    !env.BFF_TOKEN_KEY
  )
    return null;
  if (!env.APP_ORIGIN?.startsWith("https://") && !(env.ENVIRONMENT === "test" && env.APP_ORIGIN))
    return null;
  const spec = env.BFF_TOKEN_KEY;
  if (!keyrings.has(spec)) keyrings.set(spec, createKeyring(spec));
  const keyring = await keyrings.get(spec);
  if (!keyring) return null;
  let jwks = jwksSources.get(issuer);
  if (!jwks) {
    jwks = createJwksSource(issuer);
    jwksSources.set(issuer, jwks);
  }
  return {
    store: new SessionStore(env.DB),
    cfg: {
      issuer,
      clientId: env.OIDC_CLIENT_ID,
      clientSecret: env.OIDC_CLIENT_SECRET,
      redirectUri: `${env.APP_ORIGIN}/api/auth/callback`,
    },
    oidc: {
      fetch: (input, init) => fetch(input, init),
      jwks,
      nowSeconds: () => Math.floor(Date.now() / 1000),
    },
    keyring,
    appOrigin: env.APP_ORIGIN,
    now: () => Date.now(),
    waitUntil: (p) => ctx.waitUntil(p),
    forceRefreshBefore: Number(env.BFF_FORCE_REFRESH_BEFORE ?? "0") || 0,
    previewAllows: previewGate(env.PREVIEW_MODE, env.PREVIEW_ALLOWLIST),
  };
}

export function buildLibrary(env: Env): Library {
  return new Library({
    store: new LibraryStore(env.DB),
    blob: r2Blob(env.BLOB),
    now: () => Date.now(),
    randomHex: (n) =>
      Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
    readOnly: env.LIBRARY_READONLY === "1",
  });
}

function failure(f: Failure): Response {
  const { code, head, recent, missing } = f;
  const headers: Record<string, string> = { ...NO_STORE };
  if (code === "RETRY_LATER" || code === "RATE_LIMITED") headers["retry-after"] = "5";
  return Response.json(
    {
      code,
      ...(head ? { head } : {}),
      ...(recent ? { recent } : {}),
      ...(missing ? { missing } : {}),
    },
    { status: STATUS[code], headers },
  );
}

const reply = <T>(o: Outcome<T>, status: 200 | 201 = 200): Response =>
  o.ok ? Response.json(o.value, { status, headers: NO_STORE }) : failure(o);

const bad = (): Response => failure({ ok: false, code: "BAD_REQUEST" });
const num = (v: string | undefined): number | null =>
  v !== undefined && /^\d{1,15}$/.test(v) ? Number(v) : null;

const uidOf = (c: Context): string | null => {
  const parsed = Uid.safeParse(c.req.param("uid"));
  return parsed.success ? parsed.data : null;
};

type Vars = { Bindings: Env; Variables: { sub: string; lib: Library } };
type App = Hono<Vars>;

/** The two receiver paths of the dedicated lifecycle host (R7): nothing else answers there. */
const LIFECYCLE_PATHS = new Set(["/oidc/backchannel-logout", "/oidc/security-events"]);

/** Everything the lifecycle jobs touch, built from the bindings (`ROOMS` is optional until the second deploy). */
export function jobDeps(env: Env, now: () => number = Date.now): JobDeps {
  const store = new LibraryStore(env.DB);
  return {
    db: env.DB,
    blob: r2Blob(env.BLOB),
    ...(env.ROOMS ? { rooms: env.ROOMS } : {}),
    deletePins: (sub) => store.deletePins(sub),
    now,
  };
}

export interface AppOptions {
  /** Auth JWKS fetch for the lifecycle receivers (tests inject a fake Auth). */
  fetch?: typeof fetch;
  now?: () => number;
}

export function createApp(ctxOf: (c: Context) => Ctx, opts: AppOptions = {}): App {
  const app: App = new Hono();
  const lifecycleJwks = new Map<string, JwksSource>();
  const now = opts.now ?? Date.now;

  // R7: `/oidc/*` answers only OFF the app host (the lifecycle Custom Domain) and `/api/*` only ON it,
  // so neither host exposes the other's surface. No APP_ORIGIN = unconfigured = no receiver.
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    // An unparsable APP_ORIGIN is "unconfigured" (no receiver, no host rule), never a 500.
    let appHost: string | null = null;
    try {
      appHost = c.env.APP_ORIGIN ? new URL(c.env.APP_ORIGIN).host : null;
    } catch {
      appHost = null;
    }
    const receiver = LIFECYCLE_PATHS.has(url.pathname);
    if (
      receiver ? appHost === null || url.host === appHost : appHost !== null && url.host !== appHost
    )
      return new Response("Not found", { status: 404, headers: NO_STORE });
    await next();
    return undefined;
  });

  /** 404 while `LIBRARY_LIFECYCLE_RECEIVER` is not `1` (a Custom Domain is live from the deploy); 503 when unconfigured. */
  const receive = (handler: typeof handleLogout) => (c: Context<Vars>) => {
    const { env } = c;
    if (env.LIBRARY_LIFECYCLE_RECEIVER !== "1")
      return new Response("Not found", { status: 404, headers: NO_STORE });
    const issuer = (env.AUTH_ISSUER ?? "").replace(/\/$/, "");
    if (!issuer.startsWith("https://") || !env.OIDC_CLIENT_ID)
      return new Response(null, { status: 503, headers: NO_STORE });
    let jwks = lifecycleJwks.get(issuer);
    if (!jwks) {
      jwks = createJwksSource(issuer, opts.fetch ? { fetch: opts.fetch, now } : {});
      lifecycleJwks.set(issuer, jwks);
    }
    const jobs = jobDeps(env, now);
    const deps: ReceiverDeps = {
      db: env.DB,
      issuer,
      clientId: env.OIDC_CLIENT_ID,
      jwks,
      now,
      randomHex: (n) =>
        Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
      kick: (sub, kind) =>
        ctxOf(c).waitUntil(kind === "purge" ? runPurge(jobs, sub) : runRevoke(jobs, sub)),
    };
    return handler(c.req.raw, deps);
  };
  app.post("/oidc/backchannel-logout", receive(handleLogout));
  app.post("/oidc/security-events", receive(handleEvent));

  app.onError(() => {
    // Class only: error text could echo quiz content.
    // oxlint-disable-next-line no-console -- unexpected Worker failures must be visible in logs
    console.error("library: unhandled error");
    return failure({ ok: false, code: "INTERNAL" });
  });

  const configured = (c: Context<Vars>): Promise<BffDeps | null> => buildBff(c.env, ctxOf(c));

  app.all("/api/auth/*", async (c) => {
    const deps = await configured(c);
    if (!deps) return failure({ ok: false, code: "INTERNAL" });
    return authRoutes(deps).fetch(c.req.raw);
  });

  app.use("/api/library/v1/*", async (c, next) => {
    const deps = await configured(c);
    if (!deps) return failure({ ok: false, code: "INTERNAL" });
    const mutating = c.req.method !== "GET" && c.req.method !== "HEAD";
    if (mutating && !csrfOk(c.req.raw, deps.appOrigin))
      return failure({ ok: false, code: "FORBIDDEN" });
    const session = await resolveSession(deps, c.req.header("cookie") ?? null);
    if (!session.ok) return failure(session);
    const lib = buildLibrary(c.env);
    const gate = await lib.gate(session.sub, mutating);
    if (gate) return failure(gate);
    c.set("sub", session.sub);
    c.set("lib", lib);
    await next();
    for (const [k, v] of Object.entries(NO_STORE)) c.res.headers.set(k, v);
    return undefined;
  });

  const v1 = "/api/library/v1";
  app.get(`${v1}/changes`, async (c) => {
    const full = c.req.query("full") === "1";
    const since = num(c.req.query("since"));
    if (!full && since === null && c.req.query("since") !== undefined) return bad();
    return reply(
      await c.var.lib.changes(c.var.sub, {
        since,
        full,
        after: c.req.query("after") ?? "",
        gen: c.req.query("gen") ?? "",
      }),
    );
  });

  app.get(`${v1}/quizzes/:uid`, async (c) => {
    const uid = uidOf(c);
    const rev = c.req.query("rev");
    if (!uid || (rev !== undefined && num(rev) === null)) return bad();
    return reply(await c.var.lib.getQuiz(c.var.sub, uid, rev === undefined ? null : num(rev)));
  });

  app.get(`${v1}/quizzes/:uid/revisions`, async (c) => {
    const uid = uidOf(c);
    return uid ? reply(await c.var.lib.revisions(c.var.sub, uid)) : bad();
  });

  app.put(`${v1}/quizzes/:uid`, async (c) => {
    const uid = uidOf(c);
    const gen = c.req.query("gen");
    if (!uid || !gen) return bad();
    const bytes = await readLimited(c.req.raw, 512 * 1024);
    if (!bytes) return failure({ ok: false, code: "TOO_LARGE" });
    return reply(await c.var.lib.put(c.var.sub, uid, gen, new TextDecoder().decode(bytes)));
  });

  app.delete(`${v1}/quizzes/:uid`, async (c) => {
    const uid = uidOf(c);
    const baseRev = num(c.req.query("baseRev"));
    const gen = c.req.query("gen");
    if (!uid || baseRev === null || !gen) return bad();
    return reply(await c.var.lib.remove(c.var.sub, uid, baseRev, gen));
  });

  app.post(`${v1}/quizzes/:uid/restore`, async (c) => {
    const uid = uidOf(c);
    const gen = c.req.query("gen");
    if (!uid || !gen) return bad();
    const bytes = await readLimited(c.req.raw, 4096);
    if (!bytes) return failure({ ok: false, code: "TOO_LARGE" });
    try {
      return reply(
        await c.var.lib.restore(c.var.sub, uid, gen, JSON.parse(new TextDecoder().decode(bytes))),
      );
    } catch {
      return bad();
    }
  });

  app.post(`${v1}/media/missing`, async (c) => {
    const bytes = await readLimited(c.req.raw, 8192);
    if (!bytes) return failure({ ok: false, code: "TOO_LARGE" });
    try {
      const body = JSON.parse(new TextDecoder().decode(bytes)) as { names?: unknown };
      return reply(await c.var.lib.mediaMissing(c.var.sub, body.names));
    } catch {
      return bad();
    }
  });

  app.put(`${v1}/media/:name`, async (c) => {
    const length = num(c.req.header("content-length"));
    if (length === null) return bad();
    if (length > 4 * 1024 * 1024) return failure({ ok: false, code: "TOO_LARGE" });
    const bytes = await readLimited(c.req.raw, 4 * 1024 * 1024);
    if (!bytes) return failure({ ok: false, code: "TOO_LARGE" });
    const r = await c.var.lib.putMedia(
      c.var.sub,
      c.req.param("name"),
      bytes,
      c.req.header("x-content-sha256") ?? "",
    );
    return r.ok
      ? Response.json(
          { created: r.value.created },
          { status: r.value.created ? 201 : 200, headers: NO_STORE },
        )
      : failure(r);
  });

  app.get(`${v1}/media/:name`, async (c) => {
    const r = await c.var.lib.getMedia(c.var.sub, c.req.param("name"));
    if (!r.ok) return failure(r);
    return new Response(r.value.bytes as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": `image/${r.value.type === "jpg" ? "jpeg" : r.value.type}`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
        "cross-origin-resource-policy": "same-origin",
        ...NO_STORE,
      },
    });
  });

  app.get(`${v1}/usage`, async (c) => reply(await c.var.lib.usage(c.var.sub)));

  app.all("*", () => new Response("Not found", { status: 404, headers: NO_STORE }));
  return app;
}

/** Frozen RPC shapes shared with the rooms Worker (`rooms/env.ts`); change neither side alone. */
export type Resolved =
  | { ok: true; sub: string; authTime: number; createdAt: number; sref: string }
  | { ok: false; reason: "none" | "ended" | "gone" | "preview" };
/** `unverified`: a live row served from the library grace while Auth is unreachable (not a fresh proof). */
export type SessionState =
  | { state: "live"; sub: string; unverified?: true }
  | { state: "ended" | "gone" | "preview" };

const REASON = {
  UNAUTHORIZED: "none",
  SESSION_ENDED: "ended",
  ACCOUNT_GONE: "gone",
  PREVIEW_ONLY: "preview",
} as const;

/**
 * `SESSION.resolve(cookieHeader, origin)` for the rooms Worker: identity plus `sref`, no tokens.
 * Throws when the library is unconfigured or Auth is unreachable (rooms answer 503). A session served
 * from the library's own 15 min grace is NOT accepted here: room create, operator join and ownership
 * recovery need a verification now (O2, roadmap Addendum 7).
 */
export async function resolvePrincipal(
  env: Env,
  ctx: Ctx,
  cookieHeader: string,
  origin: string | null,
): Promise<Resolved> {
  const deps = await buildBff(env, ctx);
  if (!deps) throw new Error("library not configured");
  return principalWith(deps, cookieHeader, origin);
}

/** `resolvePrincipal` over built deps (the tests drive it with a fake Auth). */
export async function principalWith(
  deps: BffDeps,
  cookieHeader: string,
  origin: string | null,
): Promise<Resolved> {
  if (origin !== null && origin !== deps.appOrigin) return { ok: false, reason: "none" };
  const r = await resolveSession(deps, cookieHeader);
  if (r.ok && r.graced) throw new Error("auth unavailable");
  if (r.ok)
    return { ok: true, sub: r.sub, authTime: r.authTime, createdAt: r.createdAt, sref: r.sref };
  if (r.code === "RETRY_LATER") throw new Error("auth unavailable");
  return { ok: false, reason: REASON[r.code] };
}

const SREF = /^[0-9a-f]{64}$/;

/**
 * `SESSION.check(srefs)`: is each bound session still alive? Runs the same resolution as a cookie
 * request (including the lease-guarded refresh), so an Auth-side revoke reaches a WebSocket-only
 * game. Auth unreachable answers `live` with `unverified: true` (a row that is unrevoked and unexpired
 * keeps bound devices working, but the room must NOT count it as a verification: its 5 min grace
 * runs from the last REAL one, owner decision O2), EXCEPT after a post-restore mandatory refresh
 * (`BFF_FORCE_REFRESH_BEFORE`), which fails closed. Never extends the idle timeout.
 */
export async function checkSessions(
  env: Env,
  ctx: Ctx,
  srefs: string[],
): Promise<Record<string, SessionState>> {
  if (srefs.length === 0) return {};
  if (srefs.length > 8) throw new Error("too many srefs");
  const deps = await buildBff(env, ctx);
  if (!deps) throw new Error("library not configured");
  return checkWith(deps, srefs);
}

/** `checkSessions` over built deps (the tests drive it with a fake Auth). */
export async function checkWith(
  deps: BffDeps,
  srefs: string[],
): Promise<Record<string, SessionState>> {
  const out: Record<string, SessionState> = {};
  for (const sref of srefs) {
    if (!SREF.test(sref)) {
      out[sref] = { state: "ended" };
      continue;
    }
    const r = await resolveById(deps, sref, { touch: false });
    if (r.ok)
      out[sref] = r.graced
        ? { state: "live", sub: r.sub, unverified: true }
        : { state: "live", sub: r.sub };
    else if (r.code === "RETRY_LATER" && r.forced) {
      out[sref] = { state: "ended" }; // a mandatory post-restore refresh failed: fail closed
    } else if (r.code === "RETRY_LATER") {
      const row = await deps.store.get(sref);
      out[sref] = row ? { state: "live", sub: row.sub, unverified: true } : { state: "ended" };
    } else {
      out[sref] = {
        state: r.code === "ACCOUNT_GONE" ? "gone" : r.code === "PREVIEW_ONLY" ? "preview" : "ended",
      };
    }
  }
  return out;
}

/**
 * `SESSION.readMedia(sub, name)`: the bytes of one object of the room OWNER's pool. The rooms Worker
 * decides WHICH name a device may see (its projection refs); this only reads, keyed by `sub`.
 * An erased account, a bad name, a missing or GC-marked object is `null`.
 */
export async function readRoomMedia(
  env: Env,
  sub: string,
  name: string,
): Promise<{ body: ReadableStream; type: string; bytes: number } | null> {
  const lib = buildLibrary(env);
  if (await lib.gate(sub, false)) return null;
  const r = await lib.getMedia(sub, name);
  if (!r.ok) return null;
  const type = `image/${r.value.type === "jpg" ? "jpeg" : r.value.type}`;
  const bytes = r.value.bytes;
  return {
    body: new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(),
    type,
    bytes: bytes.byteLength,
  };
}

/**
 * Hourly cron: lifecycle jobs FIRST and in their own try (an erasure must never wait behind, or fail
 * with, GC), then media GC, tombstone prune (maintains `tomb_floor_seq`), expired sessions, revocation
 * retries. Free plan: 50 subrequests per invocation. Lifecycle shares ONE 15-operation budget across
 * all its jobs and GC takes 10 media; the rest is a handful of single statements plus up to 10 revocation
 * retries, so the worst case stays near the limit, and every part resumes on the next run.
 */
export async function runCron(env: Env, ctx: Ctx): Promise<void> {
  try {
    await runLifecycleJobs(jobDeps(env), new Budget(15));
  } catch {
    // oxlint-disable-next-line no-console -- visible in logs; class only
    console.error("lifecycle_jobs_failed");
  }
  const store = new LibraryStore(env.DB);
  const lib = buildLibrary(env);
  await lib.gc(10);
  await store.pruneTombstones(Date.now());
  const deps = await buildBff(env, ctx);
  if (deps) {
    await deps.store.deleteExpired(Date.now());
    await retryRevocations(deps);
  }
}

export const app = createApp((c) => c.executionCtx);
