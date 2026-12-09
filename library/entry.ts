import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { app, resolvePrincipal, runCron } from "./worker";

/**
 * One entrypoint for the browser (`fetch`), the cron (`scheduled`) and the rooms Worker's service
 * binding (`resolve`, R11). Pure Workers glue: everything testable lives in worker.ts.
 */
export default class Library extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> | Response {
    return app.fetch(request, this.env, this.ctx);
  }

  override async scheduled(): Promise<void> {
    await runCron(this.env, this.ctx);
  }

  resolve(
    cookieHeader: string,
    origin: string | null,
  ): Promise<{ sub: string; authTime: number; createdAt: number } | null> {
    return resolvePrincipal(this.env, this.ctx, cookieHeader, origin);
  }
}
