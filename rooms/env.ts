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
/** Service binding to the library Worker (`SESSION.resolve`, spec 2.3 R11). Identity only, no tokens. */
export interface SessionResolver {
  resolve(
    cookieHeader: string,
    origin: string | null,
  ): Promise<{ sub: string; authTime: number; createdAt: number } | null>;
}

export interface Env {
  ROOM: Namespace;
  REGISTRY: Namespace;
  /** Set only by `wrangler dev --var`; never in wrangler.jsonc. */
  ENVIRONMENT?: string;
  ROOM_AUTH?: string;
  /** `ROOM_AUTH=oidc`: Meowerse Auth issuer (https), our OAuth client id and the fixed resource audience. */
  AUTH_ISSUER?: string;
  AUTH_CLIENT_ID?: string;
  AUTH_RESOURCE_AUD?: string;
  /** `ROOM_AUTH=oidc+bff|bff`: library BFF session cookie principal (flag-gated; absent = today's behaviour). */
  SESSION?: SessionResolver;
  /** Comma-separated browser origins allowed to call the API (exact match). */
  ALLOWED_ORIGINS?: string;
}
