import { describe, expect, test } from "bun:test";
import { removeAccountRooms } from "./lifecycle-rooms";

const input = { sub: "alice", kind: "erase" as const };
const mk = (accountRemoved: () => Promise<{ rooms: number; closed: number; failed: number }>) => ({
  ROOMS: { accountRemoved },
});

describe("removeAccountRooms (O3 delivery)", () => {
  test("closes rooms, then drops the account's pins, and reports counts", async () => {
    const calls: string[] = [];
    const out = await removeAccountRooms(
      mk(async () => (calls.push("rooms"), { rooms: 2, closed: 2, failed: 0 })),
      { deletePins: async () => void calls.push("pins") },
      input,
    );
    expect(out).toEqual({ rooms: 2, closed: 2 });
    expect(calls).toEqual(["rooms", "pins"]);
  });

  test("a failed room, an unreachable rooms Worker and a missing binding all throw (durable retry) but still delete the pins", async () => {
    for (const env of [
      mk(async () => ({ rooms: 2, closed: 1, failed: 1 })),
      mk(async () => {
        throw new Error("down");
      }),
      {},
    ]) {
      let pins = 0;
      await expect(
        removeAccountRooms(env, { deletePins: async () => void (pins += 1) }, input),
      ).rejects.toThrow();
      expect(pins).toBe(1);
    }
  });

  test("a revoke keeps the pins (rooms of newer sessions survive it)", async () => {
    let pins = 0;
    await removeAccountRooms(
      mk(async () => ({ rooms: 1, closed: 1, failed: 0 })),
      { deletePins: async () => void (pins += 1) },
      { sub: "alice", kind: "revoke", revokedBefore: 5 },
    );
    expect(pins).toBe(0);
  });

  test("C2: nothing in the library calls removeAccountRooms and it has no ROOMS binding yet (BLOCKER before any connected flag; update docs/ROOMS-LIFECYCLE.md when wiring it)", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL(".", import.meta.url).pathname;
    const callers = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "lifecycle-rooms.ts")
      .filter((f) => readFileSync(dir + f, "utf8").includes("removeAccountRooms"));
    expect(callers).toEqual([]);
    expect(readFileSync(`${dir}wrangler.jsonc`, "utf8")).not.toContain('"ROOMS"');
  });

  test("a failing pin delete also throws", async () => {
    await expect(
      removeAccountRooms(
        mk(async () => ({ rooms: 0, closed: 0, failed: 0 })),
        {
          deletePins: async () => {
            throw new Error("d1");
          },
        },
        input,
      ),
    ).rejects.toThrow("d1");
  });
});
