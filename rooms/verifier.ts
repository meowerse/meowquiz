import type { Env } from "./env";

/**
 * R-AUTH. `ROOM_AUTH=synthetic` is honoured only when `ENVIRONMENT` is `dev` or `test`; any
 * other combination (including an unknown or missing environment) fails closed and the Worker
 * answers 503 on every request. The Auth SDK verifier arrives with batch E.
 */
export type AuthMode =
  | { ok: true; principal(request: Request): string | null }
  | { ok: false; reason: string };

const SYNTHETIC_SUB = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function resolveAuth(env: Pick<Env, "ENVIRONMENT" | "ROOM_AUTH">): AuthMode {
  const environment = env.ENVIRONMENT ?? "";
  if (env.ROOM_AUTH === "synthetic" && (environment === "dev" || environment === "test")) {
    return {
      ok: true,
      principal(request) {
        const header = request.headers.get("authorization") ?? "";
        const sub = header.startsWith("Bearer synthetic:")
          ? header.slice("Bearer synthetic:".length)
          : "";
        return SYNTHETIC_SUB.test(sub) ? sub : null;
      },
    };
  }
  return { ok: false, reason: `auth mode unavailable for environment "${environment}"` };
}
