/**
 * STAGING entry (rooms/wrangler.staging.jsonc only). One origin, two Workers: the library and
 * BFF paths go to `meowquiz-library-staging` through the `SESSION` service binding BEFORE the
 * rooms app runs; everything else is the unchanged rooms app. Production keeps `entry.ts`.
 * Routing precedence: with `run_worker_first: ["/api/*"]` every /api request reaches this
 * entry first, so no Cloudflare route precedence is involved on workers.dev.
 */
import rooms from "./worker";
import type { Env, SessionResolver } from "./env";
export { Room } from "./room-do";
export { Registry } from "./registry-do";

/** The same binding serves the forwarded `fetch` and the `resolve` RPC used by ROOM_AUTH=oidc+bff. */
interface StagingEnv extends Env {
  SESSION: SessionResolver & { fetch(request: Request): Promise<Response> };
}

export default {
  fetch(request: Request, env: StagingEnv, ctx: ExecutionContext): Promise<Response> | Response {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/library/") || pathname.startsWith("/api/auth/")) {
      return env.SESSION.fetch(request);
    }
    return rooms.fetch(request, env, ctx);
  },
};
