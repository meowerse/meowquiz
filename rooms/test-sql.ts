import { Database } from "bun:sqlite";
import type { Presence, RoomEnv, Sql, SqlValue } from "./room-core";

/** `bun:sqlite` behind the same seam as `SqlStorage`; tests share one file to model a rebuild. */
export function bunSql(db: Database): Sql {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

export class FakePresence implements Presence {
  readonly seen = new Map<string, number>();
  readonly online = new Set<string>();
  touch(deviceId: string, now: number): void {
    this.seen.set(deviceId, now);
  }
  lastSeen(deviceId: string): number | null {
    return this.seen.get(deviceId) ?? null;
  }
  connected(deviceId: string): boolean {
    return this.online.has(deviceId);
  }
}

export interface Clock {
  now: number;
}

export function testEnv(
  db: Database,
  clock: Clock,
  presence = new FakePresence(),
  newContent = true,
): RoomEnv {
  return {
    sql: bunSql(db),
    tx: <T>(fn: () => T): T => db.transaction(fn)(),
    now: () => clock.now,
    presence,
    newContent,
  };
}

/** A SESSION binding with no media: the pool is empty and pins always succeed. */
export const NO_MEDIA = {
  pinMedia: async () => ({ ok: true as const }),
  unpinMedia: async () => undefined,
  readMedia: async () => null,
};
