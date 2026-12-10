/** Structural bindings: lets worker.ts load (and be tested) under Bun without Workers types. */
export interface Stub {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}
export interface Namespace {
  idFromName(name: string): unknown;
  idFromString(id: string): unknown;
  newUniqueId(): { toString(): string };
  get(id: never): Stub;
}
/** Frozen RPC with the library Worker (library/worker.ts mirrors these two types). */
export type Resolved =
  | { ok: true; sub: string; authTime: number; createdAt: number; sref: string }
  | { ok: false; reason: "none" | "ended" | "gone" | "preview" };
export type SessionState = { state: "live"; sub: string } | { state: "ended" | "gone" | "preview" };

/** Service binding to the library Worker: identity (`resolve`) and liveness (`check`, at most 8 srefs). */
export interface SessionResolver {
  resolve(cookieHeader: string, origin: string | null): Promise<Resolved>;
  check(srefs: string[]): Promise<Record<string, SessionState>>;
}

export interface Env {
  ROOM: Namespace;
  REGISTRY: Namespace;
  /** Set only by `wrangler dev --var` in tests, and `production` in wrangler.jsonc. */
  ENVIRONMENT?: string;
  /** `bff` (production) or `synthetic` (dev/test only). Anything else fails closed. */
  ROOM_AUTH?: string;
  /** `ROOM_AUTH=bff`: the library BFF session (cookie principal and `check`). */
  SESSION?: SessionResolver;
  /** Comma-separated browser origins allowed to call the API (exact match). */
  ALLOWED_ORIGINS?: string;
  /** `1`: room creation answers 503 (running rooms continue). */
  ROOMS_PAUSED?: string;
}
