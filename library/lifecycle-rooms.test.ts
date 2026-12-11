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

  test("C2 wired: the receiver's jobs call removeAccountRooms; the ROOMS binding is NOT active in wrangler.jsonc until the documented second deploy", async () => {
    const { readFileSync } = await import("node:fs");
    const dir = new URL(".", import.meta.url).pathname;
    expect(readFileSync(`${dir}lifecycle/jobs.ts`, "utf8")).toContain("removeAccountRooms(");
    // The first library deploy cannot bind a Worker that does not exist yet (rooms is deployed AFTER
    // the library): the binding lives only in a comment until docs/LIBRARY-DEPLOY.md step "second deploy".
    const active = readFileSync(`${dir}wrangler.jsonc`, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(active).not.toContain('"ROOMS"');
    expect(active).not.toContain('"services"');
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
