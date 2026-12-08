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
export interface Env {
  ROOM: Namespace;
  REGISTRY: Namespace;
  /** Set only by `wrangler dev --var`; never in wrangler.jsonc. */
  ENVIRONMENT?: string;
  ROOM_AUTH?: string;
}
