import type { R2Like } from "./blob";
import type { D1Like } from "./d1";
import type { RoomsLifecycle } from "./lifecycle-rooms";

/** Structural bindings so worker.ts loads (and is tested) under Bun without Workers types. */
export interface Env {
  DB: D1Like;
  /** "1" asserts this D1 database has never used R2, including the public ledger. */
  TEXT_ONLY?: string;
  /** Independent provisioning receipt. Retire permanently before the first R2 binding. */
  TEXT_ONLY_RECEIPT?: string;
  BLOB?: R2Like;
  /** Service binding to the rooms Worker (account removal, O3). Added after rooms exists (see LIBRARY-DEPLOY). */
  ROOMS?: RoomsLifecycle;
  /** `dev`/`test` only via `wrangler dev --var`; never in wrangler.jsonc. */
  ENVIRONMENT?: string;
  /** The ONE browser origin: CSRF Origin check and redirect base. Never taken from the request. */
  APP_ORIGIN?: string;
  AUTH_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  /** Worker secrets. */
  OIDC_CLIENT_SECRET?: string;
  BFF_TOKEN_KEY?: string;
  /** Secrets, `closed` | `allowlist` | `open`; missing, empty or unknown = closed. `PREVIEW_ALLOWLIST` = comma-separated subs. */
  PREVIEW_MODE?: string;
  PREVIEW_ALLOWLIST?: string;
  /** The lifecycle receiver origin, exactly `https://quiz-lc.alxnko.dev` in production (R7, owner-approved host). */
  LIFECYCLE_ORIGIN?: string;
  /** Secret: `v1:<base64url 32+ bytes>[,v2:...]` newest first. Keys the non-reversible erasure records. */
  ERASURE_PEPPER?: string;
  /** `1`: serve the Auth lifecycle receivers (`/oidc/*` on the lifecycle host); anything else = 404. */
  LIBRARY_LIFECYCLE_RECEIVER?: string;
  /** `1`: mutations answer READ_ONLY (restore runbook, rollback). */
  LIBRARY_READONLY?: string;
  /** ms epoch after which every session must have refreshed at Auth (post-restore gate). */
  BFF_FORCE_REFRESH_BEFORE?: string;
  /** Public quiz library (Addendum 7). `PUBLIC_LIBRARY`: `0` (default) | `allowlist` | `1`; every public route is 404 while off. */
  PUBLIC_LIBRARY?: string;
  /** `1`: public image publishing. Stays `0`: the image pipeline is built (public/media.ts) but not activated. */
  PUBLIC_MEDIA?: string;
  /** Secret, comma-separated subs for `PUBLIC_LIBRARY=allowlist`. */
  PUBLIC_ALLOWLIST?: string;
  /** Secret HMAC key of the `kh` pseudonyms. NON-ROTATABLE: a lost key makes the kh rows unerasable. */
  PUB_KEY_SECRET?: string;
}
