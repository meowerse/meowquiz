import type { ChangesPage, ErrorCode, Head, Res, SyncApi } from "../contracts/library";

const BASE = "/api/library/v1";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A stuck request must never trap the user in a locked dialog: every call times out. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Uploads get extra time by size (assumes at least 32 KiB/s), so a slow link never aborts a good upload. */
const timedFetch: Fetch = (input, init) => {
  const size = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
  return fetch(input, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS + (size / 32_768) * 1000),
    ...init,
  });
};

/** Network failure and 5xx without a body are `NETWORK`/`INTERNAL`: the engine backs off, never signs out. */
async function call<T>(
  fetchFn: Fetch,
  path: string,
  init: RequestInit = {},
  read: (r: Response) => Promise<T>,
): Promise<Res<T>> {
  const method = init.method ?? "GET";
  const headers = new Headers(init.headers);
  if (method !== "GET") headers.set("x-mq-csrf", "1"); // forces a preflight cross-origin; the server also checks Origin
  let response: Response;
  try {
    response = await fetchFn(`${BASE}${path}`, {
      ...init,
      method,
      headers,
      credentials: "same-origin",
    });
  } catch {
    return { ok: false, status: 0, code: "NETWORK" };
  }
  if (response.ok) {
    try {
      return { ok: true, value: await read(response) };
    } catch {
      return { ok: false, status: response.status, code: "INTERNAL" };
    }
  }
  let body: {
    code?: ErrorCode;
    head?: Head;
    recent?: { rev: number; hash: string }[];
    missing?: string[];
  } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // not JSON: fall through to the status mapping
  }
  const retry = Number(response.headers.get("retry-after"));
  return {
    ok: false,
    status: response.status,
    code:
      body.code ??
      (response.status === 401
        ? "UNAUTHORIZED"
        : response.status === 410
          ? "ACCOUNT_GONE"
          : response.status >= 500
            ? "RETRY_LATER"
            : "INTERNAL"),
    ...(body.head ? { head: body.head } : {}),
    ...(body.recent ? { recent: body.recent } : {}),
    ...(body.missing ? { missing: body.missing } : {}),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: retry } : {}),
  };
}

const json = <T>(r: Response): Promise<T> => r.json() as Promise<T>;
type Val<K extends keyof SyncApi> =
  Awaited<ReturnType<SyncApi[K]>> extends Res<infer V> ? V : never;
const enc = encodeURIComponent;

const body = (value: unknown): RequestInit => ({
  body: JSON.stringify(value),
  headers: { "content-type": "application/json" },
});

export function createHttpApi(fetchFn: Fetch = timedFetch): SyncApi {
  return {
    changes: (q) =>
      call<ChangesPage>(
        fetchFn,
        q.full
          ? `/changes?full=1&after=${enc(q.after ?? "")}&gen=${enc(q.gen)}`
          : `/changes?since=${q.since ?? 0}&gen=${enc(q.gen)}`,
        {},
        json,
      ),
    get: (uid, rev) =>
      call<Val<"get">>(
        fetchFn,
        `/quizzes/${uid}${rev === undefined ? "" : `?rev=${rev}`}`,
        {},
        json,
      ),
    put: (uid, gen, b) =>
      call<Val<"put">>(
        fetchFn,
        `/quizzes/${uid}?gen=${enc(gen)}`,
        { method: "PUT", ...body(b) },
        json,
      ),
    del: (uid, baseRev, gen) =>
      call<Val<"del">>(
        fetchFn,
        `/quizzes/${uid}?baseRev=${baseRev}&gen=${enc(gen)}`,
        { method: "DELETE" },
        json,
      ),
    restore: (uid, gen, b) =>
      call<Val<"restore">>(
        fetchFn,
        `/quizzes/${uid}/restore?gen=${enc(gen)}`,
        { method: "POST", ...body(b) },
        json,
      ),
    revisions: (uid) => call<Val<"revisions">>(fetchFn, `/quizzes/${uid}/revisions`, {}, json),
    missing: (names) =>
      call<Val<"missing">>(fetchFn, "/media/missing", { method: "POST", ...body({ names }) }, json),
    putMedia: (name, bytes, sha256) =>
      call<Val<"putMedia">>(
        fetchFn,
        `/media/${name}`,
        {
          method: "PUT",
          body: bytes as BodyInit,
          headers: { "x-content-sha256": sha256, "content-type": "application/octet-stream" },
        },
        json,
      ),
    getMedia: (name) =>
      call(fetchFn, `/media/${name}`, {}, async (r) => new Uint8Array(await r.arrayBuffer())),
  };
}

export type SessionInfo =
  | { state: "in"; sub: string; authTime: number; expiresAt: number }
  | { state: "out" }
  | { state: "gone" }
  /** 403 PREVIEW_ONLY: signed in, but the account is not (or no longer) on the preview allowlist. */
  | { state: "preview" }
  | { state: "offline" };

/** The client's only identity source (spec 2.3). 5xx and network errors are `offline`, never `out`. */
export async function fetchSession(fetchFn: Fetch = timedFetch): Promise<SessionInfo> {
  try {
    const r = await fetchFn("/api/auth/session", { credentials: "same-origin" });
    if (r.status === 410) return { state: "gone" };
    if (r.status === 401) return { state: "out" };
    if (r.status === 403) return { state: "preview" };
    if (!r.ok) return { state: "offline" };
    const b = (await r.json()) as { sub?: string; authTime?: number; expiresAt?: number };
    return typeof b.sub === "string"
      ? { state: "in", sub: b.sub, authTime: b.authTime ?? 0, expiresAt: b.expiresAt ?? 0 }
      : { state: "out" };
  } catch {
    return { state: "offline" };
  }
}

/** Server-side logout. False when it could not be sent (offline): the caller queues `pendingLogout`. */
export async function postLogout(fetchFn: Fetch = timedFetch): Promise<boolean> {
  try {
    const r = await fetchFn("/api/auth/logout", {
      method: "POST",
      headers: { "x-mq-csrf": "1" },
      credentials: "same-origin",
      keepalive: true, // survives a tab closed right after the confirm
    });
    return r.ok || r.status === 401; // no session left is the goal already reached
  } catch {
    return false;
  }
}
