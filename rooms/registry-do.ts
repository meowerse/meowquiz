import type { Env } from "./env";
import { RegistryCore } from "./registry-core";

const HOUR = 3_600_000;
// Only these methods are reachable through the internal RPC route.
const METHODS = new Set([
  "register",
  "revoke",
  "lookup",
  "closeRoom",
  "createPairing",
  "pairingHash",
  "claimPairing",
  "pollPairing",
  "redeemGate",
  "arenaJoinGate",
  "redeemFailed",
  "createRoomGate",
  "pairingGate",
  "recoveryGate",
  "selfOperatorGate",
  "addOwner",
  "claimCreate",
  "releaseCreate",
  "markMediaWait",
  "owned",
  "lifecycleEnqueue",
  "lifecycleDenied",
  "lifecycleRooms",
  "lifecycleSettle",
  "lifecycleDue",
]);

/** Single Registry Durable Object (`idFromName("registry-v1")`). No timers: the hourly alarm prunes. */
export class Registry {
  private readonly ctx: DurableObjectState;
  private readonly core: RegistryCore;

  constructor(ctx: DurableObjectState, _env: Env) {
    this.ctx = ctx;
    this.core = new RegistryCore({
      sql: ctx.storage.sql,
      tx: (fn) => ctx.storage.transactionSync(fn),
      now: () => Date.now(),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const { m, a } = (await request.json()) as { m: string; a: unknown[] };
    if (!METHODS.has(m)) return Response.json({ error: "NOT_FOUND" }, { status: 404 });
    const method = (this.core as unknown as Record<string, (...args: unknown[]) => unknown>)[m];
    const result = method?.apply(this.core, a);
    if ((await this.ctx.storage.getAlarm()) === null && this.core.hasRows()) {
      await this.ctx.storage.setAlarm(Date.now() + HOUR);
    }
    return Response.json(result ?? null);
  }

  async alarm(): Promise<void> {
    if (this.core.prune()) await this.ctx.storage.setAlarm(Date.now() + HOUR);
  }
}
