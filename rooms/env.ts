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
export type SessionState =
  | { state: "live"; sub: string; unverified?: true }
  | { state: "ended" | "gone" | "preview" };

export type PinResult =
  | { ok: true }
  | { ok: false; code: "MEDIA_MISSING"; missing: string[] }
  | { ok: false; code: "GONE" };

/**
 * Service binding to the library Worker: identity (`resolve`), liveness (`check`, at most 8 srefs)
 * and the owner's media pool (`pinMedia`/`unpinMedia`/`readMedia`). Rooms hold no R2 binding.
 */
export interface SessionResolver {
  resolve(cookieHeader: string, origin: string | null): Promise<Resolved>;
  check(srefs: string[]): Promise<Record<string, SessionState>>;
  pinMedia(sub: string, roomId: string, names: string[], until: number): Promise<PinResult>;
  unpinMedia(roomId: string): Promise<void>;
  readMedia(
    sub: string,
    name: string,
  ): Promise<{ body: ReadableStream; type: string; bytes: number } | null>;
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
  ARENA_ENABLED?: string;
}
