/*
  Test-only (library e2e, `MQ_API_MODULE`): the REAL library Worker app (Hono, BFF, core, store) on
  bun:sqlite + an in-memory blob store, behind the static server, with a fake Auth issuer that models
  refresh rotation and reuse detection. Nothing here is deployable; no committed config enables it.
*/
import { MemoryBlob } from "../library/blob";
import type { Env } from "../library/env";
import { fakeAuth, ISSUER } from "../library/test-auth";
import { newTestDb } from "../library/test-d1";
import { createApp } from "../library/worker";

const ORIGIN = process.env["E2E_ORIGIN"] ?? "http://127.0.0.1:4181";
const { d1 } = newTestDb();
await d1
  .prepare("INSERT INTO pub_roles VALUES (?, 'moderator', ?)")
  .bind("public-mod", Date.now())
  .run();
const blob = new MemoryBlob();
const clock = {
  get now(): number {
    return Date.now();
  },
} as { now: number };
const auth = await fakeAuth(clock);

// The Worker's OIDC calls (token, jwks, revoke) go to the fake issuer, in-process.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return url.origin === ISSUER ? auth.fetch(input, init) : realFetch(input, init);
}) as typeof fetch;

const env: Env = {
  DB: d1,
  BLOB: {
    put: async (k, v, o) => blob.put(k, v as Uint8Array, o?.sha256 ?? ""),
    get: async (k) => {
      const b = await blob.get(k);
      return b ? { arrayBuffer: async () => b.buffer as ArrayBuffer } : null;
    },
    list: async ({ prefix, limit }) => ({
      objects: (await blob.list(prefix, limit)).map((key) => ({ key })),
    }),
    delete: (keys) => blob.delete(keys),
  },
  ENVIRONMENT: "test",
  PUBLIC_LIBRARY: "1",
  PUB_KEY_SECRET: "library-e2e-only",
  APP_ORIGIN: ORIGIN,
  AUTH_ISSUER: ISSUER,
  OIDC_CLIENT_ID: "mw_test",
  OIDC_CLIENT_SECRET: "s3cret",
  BFF_TOKEN_KEY: `k1:${Buffer.alloc(32, 7).toString("base64url")}`,
  PREVIEW_MODE: "open",
};
if (process.env["VITE_MQ_TEXT_ONLY"] === "1") {
  env.TEXT_ONLY = "1";
  delete env.BLOB;
}
const app = createApp(() => ({ waitUntil: () => undefined }));
const log: string[] = [];
let readOnly = false;
/** While on, a logout is answered 503 without reaching the app: the request is "lost" (tab closed, server down). */
let dropLogout = false;
/** Who the next sign-in at the fake Auth signs in as (`/__e2e/as?sub=`). */
let nextSub = "alice";

export async function handle(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/__e2e/as") {
    nextSub = url.searchParams.get("sub") ?? "alice";
    return new Response("ok");
  }
  if (url.pathname === "/__e2e/authorize") {
    // The fake Auth's sign-in page: signs `nextSub` in and sends the browser back like Auth would.
    const code = auth.issueCode(
      nextSub,
      url.searchParams.get("nonce") ?? "",
      url.searchParams.get("code_challenge") ?? "",
    );
    const back = new URL(`${ORIGIN}/api/auth/callback`);
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    back.searchParams.set("iss", ISSUER);
    return new Response(null, { status: 302, headers: { location: back.href } });
  }
  if (url.pathname === "/__e2e/log") {
    const out = Response.json(log);
    if (url.searchParams.get("reset") === "1") log.length = 0;
    return out;
  }
  if (url.pathname === "/__e2e/drop-logout") {
    dropLogout = url.searchParams.get("on") === "1";
    return new Response("ok");
  }
  if (dropLogout && url.pathname === "/api/auth/logout")
    return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
  if (url.pathname === "/__e2e/readonly") {
    readOnly = url.searchParams.get("on") === "1";
    return new Response("ok");
  }
  if (url.pathname === "/__e2e/state") {
    const count = (sql: string): unknown => d1.prepare(sql).first();
    return Response.json({
      quizzes: await count("SELECT COUNT(*) AS n FROM quizzes WHERE deleted_at IS NULL"),
      revisions: await count("SELECT COUNT(*) AS n FROM revisions"),
      media: await count("SELECT COUNT(*) AS n FROM media"),
      blobs: blob.objects.size,
    });
  }
  if (!url.pathname.startsWith("/api/auth/") && !url.pathname.startsWith("/api/library/"))
    return null;
  if (url.pathname.startsWith("/api/library/"))
    log.push(`${request.method} ${url.pathname}${url.search}`);
  const response = await app.fetch(request, {
    ...env,
    ...(readOnly ? { LIBRARY_READONLY: "1" } : {}),
  });
  const location = response.headers.get("location");
  if (url.pathname === "/api/auth/login" && location?.startsWith(`${ISSUER}/`)) {
    // The browser cannot reach the fake issuer: send it to the in-process sign-in page instead.
    const headers = new Headers(response.headers);
    headers.set("location", `${ORIGIN}/__e2e/authorize${new URL(location).search}`);
    return new Response(null, { status: 302, headers });
  }
  return response;
}
