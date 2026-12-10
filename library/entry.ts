import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import {
  app,
  checkSessions,
  resolvePrincipal,
  runCron,
  type Resolved,
  type SessionState,
} from "./worker";

/**
 * One entrypoint for the browser (`fetch`), the cron (`scheduled`) and the rooms Worker's service
 * binding (`resolve`/`check`, frozen RPC). Pure Workers glue: everything testable lives in worker.ts.
 */
export default class Library extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> | Response {
    return app.fetch(request, this.env, this.ctx);
  }

  override async scheduled(): Promise<void> {
    await runCron(this.env, this.ctx);
  }

  resolve(cookieHeader: string, origin: string | null): Promise<Resolved> {
    return resolvePrincipal(this.env, this.ctx, cookieHeader, origin);
  }

  check(srefs: string[]): Promise<Record<string, SessionState>> {
    return checkSessions(this.env, this.ctx, srefs);
  }
}
