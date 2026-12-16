import type { Context, Hono } from "hono";
import { r2Blob, type BlobStore } from "../blob";
import { csrfOk, resolveSession, type BffDeps } from "../bff/session";
import type { Env } from "../env";
import type { D1Stmt } from "../d1";
import type { Erasure } from "../erasure";
import type { Failure as LibFailure, Library } from "../core";
import { PublicLibrary, sha256Hex, type Failure, type Outcome } from "./core";
import { publicCron } from "./sweep";
import { eraseStatements, reconcilePublic } from "./lifecycle";
import {
  AppealBody,
  Category,
  Cursor,
  Language,
  ModAction,
  OpenBody,
  PatchBody,
  Pid,
  PublishBody,
  PUB_LIMITS as L,
  PUB_STATUS,
  CONTACT,
  ReportBody,
  VersionBody,
} from "./protocol";

const P = "/api/library/public/v1";
const HARDEN = {
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'",
} as const;
const NO_STORE = { "cache-control": "private, no-store", ...HARDEN } as const;
const ANON_CACHE = { "cache-control": "public, max-age=60", ...HARDEN } as const;
/** Same bytes as the library's own catch-all 404: a disabled feature is indistinguishable from an unknown path. */
const plain404 = (): Response =>
  new Response("Not found", { status: 404, headers: { "cache-control": "private, no-store" } });

export type Mode = "off" | "allowlist" | "open";
/**
 * `PUBLIC_LIBRARY`: `0` (default, anything unknown) | `allowlist` | `1`. A missing PUB_KEY_SECRET fails closed.
 * TEXT_ONLY=1 does not disable the public library: text listings live in D1 without R2.
 */
export function modeOf(env: Env): Mode {
  if (!env.PUB_KEY_SECRET) return "off";
  return env.PUBLIC_LIBRARY === "1"
    ? "open"
    : env.PUBLIC_LIBRARY === "allowlist"
      ? "allowlist"
      : "off";
}

const hmacKeys = new Map<string, Promise<CryptoKey>>();
export function khOfSecret(secret: string): (subject: string) => Promise<string> {
  let key = hmacKeys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    hmacKeys.set(secret, key);
  }
  const k = key;
  return async (subject) =>
    [
      ...new Uint8Array(
        await crypto.subtle.sign("HMAC", await k, new TextEncoder().encode(subject)),
      ),
    ]
      .slice(0, 16)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
}

/** Public text library works without R2: TEXT_ONLY=1 or a missing bucket yields no blob (no ledger, no media). */
function publicBlob(env: Env): BlobStore | null {
  return env.TEXT_ONLY === "1" || env.TEXT_ONLY_RECEIPT || !env.BLOB ? null : r2Blob(env);
}

export function buildPublic(
  env: Env,
  erasure: Erasure,
  now: () => number = () => Date.now(),
): PublicLibrary {
  const blob = publicBlob(env);
  return new PublicLibrary({
    d1: env.DB,
    blob,
    now,
    erasure,
    randomHex: (n) =>
      Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
    khOf: khOfSecret(env.PUB_KEY_SECRET ?? ""),
    mediaOn: env.PUBLIC_MEDIA === "1" && blob !== null,
    readOnly: env.LIBRARY_READONLY === "1",
  });
}

/**
 * The public-library cascade for the lifecycle receiver and purge job (both hold the RAW sub). The sub-keyed
 * statements are ALWAYS emitted (they need no secret); the kh-keyed ones (reports, usage, mod log) only with
 * `PUB_KEY_SECRET`. A cascade that ran without it is completed later by `reconcilePublic` from the job row.
 */
export function publicEraser(env: Env): (sub: string, at: number) => Promise<D1Stmt[]> {
  const khOf = env.PUB_KEY_SECRET ? khOfSecret(env.PUB_KEY_SECRET) : null;
  return async (sub, at) =>
    eraseStatements(
      env.DB,
      sub,
      khOf ? await khOf(sub) : null,
      at,
      khOf ? await khOf(`sub:${sub}`) : null,
    );
}

/** Hourly cron entry (one line in `runCron`): ledger replay, content sweep, erasure/wipe reconcile. */
export async function runPublicCron(
  env: Env,
  erasure: Erasure,
  take: (n: number) => boolean = () => true,
): Promise<void> {
  if (!env.PUB_KEY_SECRET) return;
  if (!take(1)) return; // reserve the reconcile select’s budget
  const lib = buildPublic(env, erasure);
  // Own try: a purge row that keeps failing must not skip the sweep, replay and housekeeping.
  try {
    await reconcilePublic(lib, 20, take);
  } catch {
    // oxlint-disable-next-line no-console -- visible in logs; class only
    console.error("public_reconcile_failed");
  }
  await publicCron(lib, take);
}

// shortcut: per-isolate fixed window; Workers Free has no verified Rate Limiting binding and the
// single free WAF rule is taken. Best effort per isolate, backed by the D1 daily caps and the breaker.
const windows = new Map<string, { n: number; at: number }>();
const PER_MINUTE = 120;
export function limited(key: string, now: number): boolean {
  const w = windows.get(key);
  if (!w || now - w.at >= 60_000) {
    windows.delete(key); // re-insert at the end: Map order is recency, so eviction drops the oldest
    windows.set(key, { n: 1, at: now });
    // Evict the oldest entry, never everyone: a full reset would hand every abuser a fresh window.
    if (windows.size > 5000) windows.delete(windows.keys().next().value as string);
    return false;
  }
  return ++w.n > PER_MINUTE;
}

/** IPv4 as is; IPv6 by its /64 (one subscriber owns the whole prefix). */
export function ipKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const mapped =
    /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip) ??
    /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (mapped) {
    if (mapped[2] === undefined) return mapped[1] ?? ip;
    const [hi, lo] = [parseInt(mapped[1] ?? "0", 16), parseInt(mapped[2], 16)];
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  const [h = "", t = ""] = ip.split("::");
  const head = h ? h.split(":") : [];
  const tail = t ? t.split(":") : [];
  const mid = ip.includes("::") ? Array(Math.max(0, 8 - head.length - tail.length)).fill("0") : [];
  const groups = [...head, ...mid, ...tail].map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""));
  return `v6:${groups.slice(0, 4).join(":")}`;
}
let breakerCache = { at: 0, open: false };

/** Tests only: the breaker and rate-limit state are per isolate. */
export function resetIsolateState(): void {
  breakerCache = { at: 0, open: false };
  windows.clear();
}

const respond = (f: Failure | LibFailure): Response => {
  const x = f as Failure;
  const headers: Record<string, string> = { ...NO_STORE };
  if (f.code === "RETRY_LATER" || f.code === "RATE_LIMITED")
    headers["retry-after"] = String(x.retryAfter ?? 5);
  return Response.json(
    {
      code: f.code,
      ...(x.item ? { item: x.item } : {}),
      ...(x.contact ? { contact: x.contact } : {}),
      ...(x.missing ? { missing: x.missing } : {}),
    },
    { status: PUB_STATUS[f.code], headers },
  );
};
const bad = (): Response => respond({ ok: false, code: "BAD_REQUEST" });
const notFound = (): Response => respond({ ok: false, code: "NOT_FOUND" });
const user = (o: Outcome<unknown>, status: 200 | 201 = 200): Response =>
  o.ok ? Response.json(o.value, { status, headers: NO_STORE }) : respond(o);

async function readJson(request: Request, max: number): Promise<unknown | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  try {
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(all));
  } catch {
    return undefined;
  }
}

/** Anonymous GET answer: depends only on the URL; cacheable; weak ETag; a valid 304. */
async function anonJson(request: Request, body: unknown, etag?: string): Promise<Response> {
  const text = JSON.stringify(body);
  const tag = etag ?? `W/"${(await sha256Hex(text)).slice(0, 24)}"`;
  const headers = { ...ANON_CACHE, etag: tag };
  const inm = request.headers.get("if-none-match");
  if (inm && inm.split(",").some((t) => t.trim() === tag || t.trim() === "*"))
    return new Response(null, { status: 304, headers });
  return new Response(text, {
    status: 200,
    headers: { ...headers, "content-type": "application/json" },
  });
}

export type Route = "anon" | "user" | "mod" | null;
function classify(method: string, path: string): Route {
  const rest = path.slice(P.length);
  if (method === "GET" && (rest === "/discover" || rest === "/search" || /^\/p\/[^/]+$/.test(rest)))
    return "anon";
  if (method === "POST" && /^\/p\/[^/]+\/open$/.test(rest)) return "anon";
  if (rest.startsWith("/mod/")) return "mod";
  if (
    rest === "/me" ||
    rest === "/mine" ||
    /^\/mine\/[^/]+(\/(versions|advance|appeal))?$/.test(rest) ||
    /^\/p\/[^/]+\/(reports|media\/[^/]+)$/.test(rest)
  )
    return "user";
  return null;
}

/** Moderation and publishing need a verified session, like main's `principalWith` (Auth must have answered). */
export function gracedRefused(route: Route, method: string, path: string): boolean {
  // Publishing and every edit of a published listing (POST /mine, POST /mine/:pid/versions, PATCH
  // /mine/:pid) need a verified session; withdrawing (DELETE) and appealing stay available (N4).
  return (
    route === "mod" ||
    (method !== "GET" && method !== "DELETE" && /\/mine(\/[^/]+(\/versions)?)?$/.test(path))
  );
}

export interface PublicHooks {
  bff(c: Context): Promise<BffDeps | null>;
  gate(env: Env, sub: string, mutating: boolean): Promise<LibFailure | null>;
  /** The same erasure keying as the private library; `null` fails the feature closed. */
  erasure(env: Env): Erasure | null;
}
export type PubVars = { authTime: number; pub: PublicLibrary; role: "moderator" | "admin" };
type Vars = { Bindings: Env; Variables: { sub: string; lib: Library } & PubVars };

/** Mounted OUTSIDE `/api/library/v1/*`: the anonymous routes get none of its cookie/session middleware. */
export function mountPublic(app: Hono<Vars>, h: PublicHooks): void {
  app.use(`${P}/*`, async (c, next) => {
    const mode = modeOf(c.env);
    const route = classify(c.req.method, new URL(c.req.url).pathname);
    if (mode === "off" || route === null) return plain404();
    const erasure = h.erasure(c.env);
    if (!erasure) return plain404();
    const pub = buildPublic(c.env, erasure);
    c.set("pub", pub);
    const now = Date.now();
    if (now - breakerCache.at > 30_000) breakerCache = { at: now, open: await pub.breakerOpen() };
    if (breakerCache.open) return respond({ ok: false, code: "RETRY_LATER", retryAfter: 300 });
    const mutating = c.req.method !== "GET";
    const session = route !== "anon" || mode === "allowlist";
    if (!session) {
      // ANONYMOUS: never reads the cookie header, never resolves a session, sets no cookie, no CORS.
      if (mutating) {
        const origin = c.env.APP_ORIGIN ?? "";
        if (c.req.header("origin") !== origin || c.req.header("x-mq-csrf") !== "1")
          return respond({ ok: false, code: "FORBIDDEN" });
      }
      if (limited(ipKey(c.req.header("cf-connecting-ip")), now))
        return respond({ ok: false, code: "RATE_LIMITED", retryAfter: 60 });
      return next();
    }
    const deps = await h.bff(c);
    if (!deps) return respond({ ok: false, code: "INTERNAL" });
    if (mutating && !csrfOk(c.req.raw, deps.appOrigin))
      return respond({ ok: false, code: "FORBIDDEN" });
    const s = await resolveSession(deps, c.req.header("cookie") ?? null);
    if (!s.ok) return mode === "allowlist" ? plain404() : respond(s);
    if (
      mode === "allowlist" &&
      !(c.env.PUBLIC_ALLOWLIST ?? "")
        .split(",")
        .map((x) => x.trim())
        .includes(s.sub)
    )
      return plain404();
    // A grace-served session is not a fresh verification: no moderation, no publishing (M1).
    if (s.graced && gracedRefused(route, c.req.method, new URL(c.req.url).pathname))
      return respond({ ok: false, code: "RETRY_LATER" });
    // Open is a read of a doc, not a mutation, for the read-only gate (it just skips counting upstream).
    const gate = await h.gate(c.env, s.sub, mutating && route !== "anon");
    if (gate) return respond(gate);
    c.set("sub", s.sub);
    c.set("authTime", s.authTime);
    if (route === "mod") {
      const role = await pub.role(s.sub);
      if (!role) return respond({ ok: false, code: "FORBIDDEN" });
      c.set("role", role);
    }
    await next();
    for (const [k, v] of Object.entries(NO_STORE)) c.res.headers.set(k, v);
    return undefined;
  });

  const anonMode = (c: Context<Vars>): boolean => modeOf(c.env) === "open";
  const out = async (c: Context<Vars>, body: unknown, etag?: string): Promise<Response> =>
    anonMode(c) ? anonJson(c.req.raw, body, etag) : Response.json(body, { headers: NO_STORE });

  const listQuery = (c: Context<Vars>, search: boolean) => {
    const q = (k: string) => c.req.query(k);
    const category = q("category");
    const language = q("language");
    const cursor = q("cursor");
    const lim = q("limit");
    const limit = lim === undefined ? L.pageDefault : /^\d{1,2}$/.test(lim) ? Number(lim) : 0;
    if (limit < 1 || limit > L.pageMax) return null;
    if (category !== undefined && !Category.safeParse(category).success) return null;
    if (language !== undefined && !Language.safeParse(language).success) return null;
    if (cursor !== undefined && !Cursor.safeParse(cursor).success) return null;
    const text = search ? (q("q") ?? "") : "";
    if (text.length > L.queryMax) return null;
    return { q: text, category, language, cursor: cursor ?? null, limit };
  };

  app.get(`${P}/discover`, async (c) => {
    const f = listQuery(c, false);
    return f ? out(c, await c.var.pub.discover(f)) : bad();
  });
  app.get(`${P}/search`, async (c) => {
    const f = listQuery(c, true);
    return f ? out(c, await c.var.pub.search(f)) : bad();
  });
  app.get(`${P}/p/:pid`, async (c) => {
    if (!Pid.safeParse(c.req.param("pid")).success) return notFound();
    const r = await c.var.pub.previewOf(c.req.param("pid"));
    return r.ok ? out(c, r.value.body, r.value.etag) : respond(r);
  });
  app.post(`${P}/p/:pid/open`, async (c) => {
    const body = OpenBody.safeParse(await readJson(c.req.raw, 256));
    if (!body.success || !Pid.safeParse(c.req.param("pid")).success) return bad();
    const pub = c.var.pub;
    // Anonymous callers are keyed by an HMAC of the IP (never stored raw); a signed-in allowlist preview uses its sub.
    const kh = await pub.d.khOf(
      c.var.sub ? `sub:${c.var.sub}` : `ip:${ipKey(c.req.header("cf-connecting-ip"))}`,
    );
    return user(await pub.open(c.req.param("pid"), body.data.intent, kh));
  });

  app.get(`${P}/me`, async (c) =>
    Response.json(await c.var.pub.me(c.var.sub), { headers: NO_STORE }),
  );
  app.post(`${P}/p/:pid/reports`, async (c) => {
    const body = ReportBody.safeParse(await readJson(c.req.raw, 4096));
    if (!body.success || !Pid.safeParse(c.req.param("pid")).success) return bad();
    const r = await c.var.pub.report(c.var.sub, c.req.param("pid"), body.data);
    return r.ok
      ? Response.json(
          { id: r.value.id, contact: CONTACT },
          { status: r.value.created ? 201 : 200, headers: NO_STORE },
        )
      : respond(r);
  });
  app.get(`${P}/p/:pid/media/:name`, () => notFound()); // PUBLIC_MEDIA stays off (Addendum 7)

  app.get(`${P}/mine`, async (c) =>
    Response.json({ items: await c.var.pub.mine(c.var.sub) }, { headers: NO_STORE }),
  );
  app.post(`${P}/mine`, async (c) => {
    const body = PublishBody.safeParse(await readJson(c.req.raw, 4096));
    if (!body.success) return bad();
    const r = await c.var.pub.publish(c.var.sub, body.data);
    return r.ok
      ? Response.json(
          { item: r.value.item, remaining: 0 },
          { status: r.value.created ? 201 : 200, headers: NO_STORE },
        )
      : respond(r);
  });
  app.post(`${P}/mine/:pid/versions`, async (c) => {
    const body = VersionBody.safeParse(await readJson(c.req.raw, 1024));
    if (!body.success || !Pid.safeParse(c.req.param("pid")).success) return bad();
    const r = await c.var.pub.newVersion(c.var.sub, c.req.param("pid"), body.data);
    return r.ok
      ? Response.json({ item: r.value.item, remaining: 0 }, { headers: NO_STORE })
      : respond(r);
  });
  app.post(`${P}/mine/:pid/advance`, () => notFound()); // media copy: PUBLIC_MEDIA=0
  app.patch(`${P}/mine/:pid`, async (c) => {
    const body = PatchBody.safeParse(await readJson(c.req.raw, 4096));
    if (!body.success || !Pid.safeParse(c.req.param("pid")).success) return bad();
    return user(await c.var.pub.patch(c.var.sub, c.req.param("pid"), body.data));
  });
  app.delete(`${P}/mine/:pid`, async (c) =>
    Pid.safeParse(c.req.param("pid")).success
      ? user(await c.var.pub.unpublish(c.var.sub, c.req.param("pid")))
      : bad(),
  );
  app.post(`${P}/mine/:pid/appeal`, async (c) => {
    const body = AppealBody.safeParse(await readJson(c.req.raw, 4096));
    if (!body.success || !Pid.safeParse(c.req.param("pid")).success) return bad();
    const r = await c.var.pub.appeal(c.var.sub, c.req.param("pid"), body.data.text);
    return r.ok ? Response.json({}, { status: 201, headers: NO_STORE }) : respond(r);
  });

  app.get(`${P}/mod/queue`, async (c) =>
    Response.json(await c.var.pub.queue(), { headers: NO_STORE }),
  );
  app.get(`${P}/mod/p/:pid`, async (c) =>
    Pid.safeParse(c.req.param("pid")).success
      ? user(await c.var.pub.caseView(c.req.param("pid")))
      : bad(),
  );
  app.get(`${P}/mod/p/:pid/doc`, async (c) => {
    const ver = c.req.query("ver");
    if (!Pid.safeParse(c.req.param("pid")).success || (ver !== undefined && !/^\d{1,6}$/.test(ver)))
      return bad();
    return user(await c.var.pub.modDoc(c.req.param("pid"), ver === undefined ? null : Number(ver)));
  });
  app.post(`${P}/mod/p/:pid/action`, async (c) => {
    const body = ModAction.safeParse(await readJson(c.req.raw, 2048));
    if (!body.success || !Pid.safeParse(c.req.param("pid")).success) return bad();
    const role = c.var.role;
    const fresh = [
      "takedown",
      "reinstate",
      "hold",
      "release",
      "ban_publisher",
      "unban_publisher",
      "deny_content",
      "uphold",
    ];
    if (
      fresh.includes(body.data.action) &&
      Math.floor(Date.now() / 1000) - c.var.authTime > L.freshSeconds
    )
      return respond({ ok: false, code: "FRESH_AUTH_REQUIRED" });
    return user(await c.var.pub.act({ sub: c.var.sub, role }, c.req.param("pid"), body.data));
  });
}
