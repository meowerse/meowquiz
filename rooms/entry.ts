import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { accountRemoved, sweep, type AccountRemoval } from "./lifecycle-worker";
import app from "./worker";

/** Worker entry: the Hono app, the lifecycle RPC for the library, and the retry cron. */
export { Room } from "./room-do";
export { Registry } from "./registry-do";

/**
 * Pure Workers glue (logic and tests live in lifecycle-worker.ts). `accountRemoved` is the
 * service-binding RPC the library lifecycle receiver calls on account deletion or revocation.
 */
export default class Rooms extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> | Response {
    return app.fetch(request, this.env, this.ctx);
  }

  override async scheduled(): Promise<void> {
    await sweep(this.env);
  }

  accountRemoved(input: AccountRemoval) {
    return accountRemoved(this.env, input);
  }
}
