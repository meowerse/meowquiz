import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Env, Stub } from "./env";
import {
  LIMITS,
  SUBPROTOCOL,
  TOKEN_PREFIX,
  claimBodySchema,
  codeBodySchema,
  pairingBodySchema,
  recoverBodySchema,
} from "./protocol";
import type { ErrorCode } from "./protocol";
import type { Gate } from "./registry-core";
import { TOKEN_PATTERN } from "./util";
import { AuthUnavailableError, resolveAuth, type AuthMode } from "./verifier";
import { metric } from "./metrics";

type Ctx = { Bindings: Env; Variables: { auth: Extract<AuthMode, { ok: true }> } };

const STATUS: Record<ErrorCode, ContentfulStatusCode> = {
  BAD_MESSAGE: 400,
  FORBIDDEN: 403,
  STALE_EPOCH: 409,
  REVISION_CONFLICT: 409,
  INVALID_TRANSITION: 409,
  ID_REUSED: 409,
  ROOM_CLOSED: 404,
  ROOM_FULL: 409,
  RATE_LIMITED: 429,
  CODE_INVALID: 400,
  QUIZ_INVALID: 422,
  QUIZ_HAS_MEDIA: 422,
  TOO_LARGE: 413,
  ROOM_TOO_OLD: 409,
  INTERNAL: 500,
};

/** Reads at most `max` bytes. A chunked body has no trustworthy Content-Length, so count as it streams. */
async function readLimited(request: Request, max: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function registry(env: Env): Stub {
  return env.REGISTRY.get(env.REGISTRY.idFromName("registry-v1") as never);
}

async function reg<T>(env: Env, m: string, ...a: unknown[]): Promise<T> {
  const response = await registry(env).fetch("https://registry.internal/rpc", {
    method: "POST",
    body: JSON.stringify({ m, a }),
  });
  return (await response.json()) as T;
}

/** A malformed room id is a 404 with no Durable Object touched. */
function roomStub(env: Env, roomId: string): Stub | null {
  try {
    return env.ROOM.get(env.ROOM.idFromString(roomId) as never);
  } catch {
    return null;
  }
}

function roomCall(
  stub: Stub,
  path: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return stub.fetch(`https://room.internal${path}`, { method: "POST", headers, body });
}

export const app = new Hono<Ctx>();

/** A JWKS outage is "try later" (503), never a 401 that would sign the user out. */
app.onError((error, c) => {
  if (error instanceof AuthUnavailableError) {
    metric("auth_unavailable");
    return c.json({ error: "AUTH_UNAVAILABLE" }, 503);
  }
  // Class only: error text could echo request content.
  // oxlint-disable-next-line no-console -- unexpected Worker failures must be visible in logs
  console.error("rooms: unhandled error");
  return c.json({ error: "INTERNAL" }, 500);
});

/**
 * Origin check. Auth is a bearer token or a device token (never a cookie), so this is defence
 * in depth: a browser always sends `Origin` on a WebSocket upgrade and on cross-origin POSTs,
 * and a page on any other origin must not be able to drive this API. Non-browser clients send
 * no `Origin` and are unaffected. `dev`/`test` also accept loopback origins.
 */
export function originAllowed(origin: string | undefined, env: Env): boolean {
  if (!origin) return true;
  const allowed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) return true;
  if (env.ENVIRONMENT === "dev" || env.ENVIRONMENT === "test") {
    try {
      const { hostname } = new URL(origin);
      return hostname === "127.0.0.1" || hostname === "localhost";
    } catch {
      return false;
    }
  }
  return false;
}

app.use("/api/*", async (c, next) => {
  if (!originAllowed(c.req.header("origin"), c.env)) {
    metric("origin_denied");
    return c.json({ error: "FORBIDDEN" }, 403);
  }
  return next();
});

// R-AUTH gate: runs before every route, including the WebSocket upgrade.
app.use("*", async (c, next) => {
  const auth = resolveAuth(c.env);
  if (!auth.ok) {
    // oxlint-disable-next-line no-console -- a fail-closed misconfiguration must be visible in Workers logs
    console.error(`rooms: ${auth.reason}`);
    return c.json({ error: "AUTH_UNAVAILABLE" }, 503);
  }
  c.set("auth", auth);
  return next();
});

const addressOf = (c: { req: { header(name: string): string | undefined } }): string =>
  c.req.header("cf-connecting-ip") ?? "unknown";

const UNAUTHENTICATED = { error: "UNAUTHENTICATED" } as const;
const NOT_FOUND = { error: "ROOM_CLOSED" } as const;

/** Relays a Room Durable Object answer; its `{error}` codes map to HTTP statuses. */
async function relay(
  c: { json(o: unknown, s: number): Response },
  response: Response,
): Promise<Response> {
  const body = (await response.json()) as { error?: ErrorCode };
  return c.json(body, body.error ? STATUS[body.error] : (response.status as ContentfulStatusCode));
}

function retryAfter(c: Context<Ctx>, gate: Gate): Response | null {
  if (gate.ok) return null;
  metric("rate_limited");
  c.header("Retry-After", String(gate.retryAfter));
  return c.json({ error: "RATE_LIMITED" }, 429);
}

// ---- rooms ---------------------------------------------------------------------------------

app.post("/api/rooms", async (c) => {
  const sub = await c.var.auth.principal(c.req.raw);
  if (!sub) return c.json(UNAUTHENTICATED, 401);
  const blocked = retryAfter(c, await reg<Gate>(c.env, "createRoomGate", sub));
  if (blocked) return blocked;
  const body = await readLimited(c.req.raw, LIMITS.uploadBytes);
  if (body === null) return c.json({ error: "TOO_LARGE" }, 413);
  const id = c.env.ROOM.newUniqueId();
  const response = await roomCall(c.env.ROOM.get(id as never), "/create", body, {
    "x-room-sub": sub,
  });
  const created = (await response.clone().json()) as { error?: ErrorCode };
  if (!created.error) {
    metric("room_created");
    await reg(c.env, "addOwner", sub, id.toString());
  }
  return relay(c, response);
});

app.get("/api/rooms/mine", async (c) => {
  const sub = await c.var.auth.principal(c.req.raw);
  if (!sub) return c.json(UNAUTHENTICATED, 401);
  return c.json({ rooms: await reg<string[]>(c.env, "owned", sub) });
});

// Owner recovery REVOKES the owner's other devices, so it needs (1) the account, (2) proof it
// signed in again just now, (3) an explicit confirmation and (4) a per-account rate limit.
// A normal reconnect is a WebSocket with a device token and never reaches this route.
app.post("/api/rooms/:id/devices", async (c) => {
  const sub = await c.var.auth.principal(c.req.raw);
  if (!sub) return c.json(UNAUTHENTICATED, 401);
  const stub = roomStub(c.env, c.req.param("id"));
  if (!stub) return c.json(NOT_FOUND, 404);
  const raw = await readLimited(c.req.raw, 256);
  const confirmed = recoverBodySchema.safeParse(raw === null ? null : safeJson(raw));
  if (!confirmed.success) return c.json({ error: "BAD_MESSAGE" }, 400);
  if ((await c.var.auth.fresh(c.req.raw)) !== sub) {
    return c.json({ error: "FRESH_AUTH_REQUIRED" }, 401);
  }
  const blocked = retryAfter(c, await reg<Gate>(c.env, "recoveryGate", sub));
  if (blocked) return blocked;
  metric("owner_recovery");
  return relay(c, await roomCall(stub, "/devices", "", { "x-room-sub": sub }));
});

// Same-account second operator: the account that owns the room adds another operator device with
// just its access token (no code, no fresh sign-in). Nothing is revoked; a different account is 403.
app.post("/api/rooms/:id/operators/self", async (c) => {
  const sub = await c.var.auth.principal(c.req.raw);
  if (!sub) return c.json(UNAUTHENTICATED, 401);
  const stub = roomStub(c.env, c.req.param("id"));
  if (!stub) return c.json(NOT_FOUND, 404);
  const blocked = retryAfter(c, await reg<Gate>(c.env, "selfOperatorGate", sub));
  if (blocked) return blocked;
  metric("operator_self");
  return relay(c, await roomCall(stub, "/operators", "", { "x-room-sub": sub }));
});

// ---- flow B: viewer / privileged codes -----------------------------------------------------

async function join(
  c: Context<Ctx>,
  kind: "viewer" | "privileged",
  sub: string | null,
): Promise<Response> {
  const address = addressOf(c);
  const blocked = retryAfter(c, await reg<Gate>(c.env, "redeemGate", address));
  if (blocked) return blocked;
  const raw = await readLimited(c.req.raw, 1024);
  const parsed = codeBodySchema.safeParse(raw === null ? null : safeJson(raw));
  const fail = async (): Promise<Response> => {
    await reg(c.env, "redeemFailed", address);
    return c.json({ error: "CODE_INVALID" }, 400);
  };
  if (!parsed.success) return fail();
  const route = await reg<{ roomId: string } | null>(c.env, "lookup", parsed.data.code, kind);
  const stub = route ? roomStub(c.env, route.roomId) : null;
  if (!route || !stub) return fail();
  const response = await roomCall(
    stub,
    `/redeem-${kind}`,
    JSON.stringify({ code: parsed.data.code }),
    sub ? { "x-room-sub": sub } : {},
  );
  const result = (await response.clone().json()) as { error?: ErrorCode };
  if (result.error === "CODE_INVALID") await reg(c.env, "redeemFailed", address);
  const body = (await response.json()) as Record<string, unknown>;
  return c.json(
    result.error ? body : { ...body, roomId: route.roomId },
    result.error ? STATUS[result.error] : 200,
  );
}

app.post("/api/join", (c) => join(c, "viewer", null));

app.post("/api/join/privileged", async (c) => {
  const sub = await c.var.auth.principal(c.req.raw);
  if (!sub) return c.json(UNAUTHENTICATED, 401);
  return join(c, "privileged", sub);
});

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---- flow A: display pairing ---------------------------------------------------------------

app.post("/api/pairings", async (c) => {
  const blocked = retryAfter(c, await reg<Gate>(c.env, "pairingGate", addressOf(c)));
  if (blocked) return blocked;
  const raw = await readLimited(c.req.raw, 1024);
  const parsed = pairingBodySchema.safeParse(raw === null ? null : safeJson(raw));
  if (!parsed.success) return c.json({ error: "BAD_MESSAGE" }, 400);
  return c.json(await reg(c.env, "createPairing", parsed.data.tokenHash), 201);
});

app.get("/api/pairings/:code", async (c) => {
  // The answer is a one-shot delivery: never cache it.
  c.header("Cache-Control", "no-store");
  const secret = c.req.header("x-pairing-secret") ?? "";
  if (!TOKEN_PATTERN.test(secret)) return c.json({ error: "CODE_INVALID" }, 404);
  const polled = await reg<{ status: string; payload?: unknown } | null>(
    c.env,
    "pollPairing",
    c.req.param("code"),
    secret,
  );
  if (!polled) return c.json({ error: "CODE_INVALID" }, 404);
  return polled.status === "pending" ? c.json(polled, 202) : c.json(polled.payload, 200);
});

app.post("/api/pairings/claim", async (c) => {
  const sub = await c.var.auth.principal(c.req.raw);
  if (!sub) return c.json(UNAUTHENTICATED, 401);
  const address = addressOf(c);
  const blocked = retryAfter(c, await reg<Gate>(c.env, "redeemGate", address));
  if (blocked) return blocked;
  const raw = await readLimited(c.req.raw, 1024);
  const parsed = claimBodySchema.safeParse(raw === null ? null : safeJson(raw));
  const deviceToken = c.req.header("x-device-token") ?? "";
  // Every refusal looks the same and counts toward the failure limit: no oracle on codes,
  // rooms, roles or capacity.
  const fail = async (): Promise<Response> => {
    await reg(c.env, "redeemFailed", address);
    return c.json({ error: "CODE_INVALID" }, 400);
  };
  if (!parsed.success || !TOKEN_PATTERN.test(deviceToken)) return fail();
  const { code, roomId } = parsed.data;
  const stub = roomStub(c.env, roomId);
  const tokenHash = stub ? await reg<string | null>(c.env, "pairingHash", code) : null;
  if (!stub || !tokenHash) return fail();
  const minted = await roomCall(stub, "/pair-viewer", JSON.stringify({ tokenHash }), {
    "x-room-sub": sub,
    "x-device-token": deviceToken,
  });
  const device = (await minted.json()) as {
    error?: ErrorCode;
    deviceId?: string;
    title?: string;
    hostLabel?: string;
  };
  if (device.error === "INTERNAL") return c.json({ error: "INTERNAL" }, 500);
  if (device.error || !device.deviceId) return fail();
  const won = await reg<boolean>(c.env, "claimPairing", code, {
    roomId,
    deviceId: device.deviceId,
    title: device.title ?? "",
    hostLabel: device.hostLabel ?? "",
  });
  if (!won) {
    await roomCall(stub, "/discard", JSON.stringify({ deviceId: device.deviceId }));
    return fail();
  }
  return c.json({ ok: true }, 200);
});

// ---- WebSocket -----------------------------------------------------------------------------

app.get("/api/rooms/:id/ws", async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "BAD_MESSAGE" }, 426);
  const offered = (c.req.header("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
  if (!offered.includes(SUBPROTOCOL)) return c.json({ error: "UNSUPPORTED_PROTOCOL" }, 426);
  const token = offered.find((p) => p.startsWith(TOKEN_PREFIX))?.slice(TOKEN_PREFIX.length) ?? "";
  if (!TOKEN_PATTERN.test(token)) return c.json({ error: "FORBIDDEN" }, 401);
  const stub = roomStub(c.env, c.req.param("id"));
  if (!stub) return c.json(NOT_FOUND, 404);
  return stub.fetch(c.req.raw);
});

// ---- test-only introspection (ENVIRONMENT=test; the R-AUTH gate already ran) ----------------

app.all("/api/debug/rooms/:id/:op?", async (c) => {
  if (c.env.ENVIRONMENT !== "test") return c.json({ error: "NOT_FOUND" }, 404);
  const stub = roomStub(c.env, c.req.param("id"));
  if (!stub) return c.json(NOT_FOUND, 404);
  const op = c.req.param("op") ?? "";
  if (!["", "expire", "probe-deleteall"].includes(op)) return c.json({ error: "NOT_FOUND" }, 404);
  return stub.fetch(`https://room.internal/debug${op ? `-${op}` : ""}`);
});

app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));

export default app;
