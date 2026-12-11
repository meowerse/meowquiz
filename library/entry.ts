import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import {
  app,
  buildLibrary,
  checkSessions,
  readRoomMedia,
  resolvePrincipal,
  runCron,
  type Resolved,
  type SessionState,
} from "./worker";

/**
 * One entrypoint for the browser (`fetch`), the cron (`scheduled`) and the rooms Worker's service
 * binding (`resolve`/`check`/`pinMedia`/`unpinMedia`/`readMedia`, frozen RPC). Pure Workers glue: everything testable lives in worker.ts.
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

  /** Room media (frozen RPC): pins protect GC while a room shows the owner's images. */
  pinMedia(sub: string, roomId: string, names: string[], until: number) {
    return buildLibrary(this.env).pinMedia(sub, roomId, names, until);
  }

  unpinMedia(roomId: string): Promise<void> {
    return buildLibrary(this.env).unpinMedia(roomId);
  }

  /** Purge Phase B (frozen RPC): drops every room pin of an erased account. */
  deletePins(sub: string): Promise<void> {
    return buildLibrary(this.env).deletePins(sub);
  }

  readMedia(sub: string, name: string) {
    return readRoomMedia(this.env, sub, name);
  }
}
