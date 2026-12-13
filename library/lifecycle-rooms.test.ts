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

  test("production routes lifecycle events to the library and binds room cleanup", async () => {
    const config = Bun.JSONC.parse(
      await Bun.file(new URL("./wrangler.jsonc", import.meta.url)).text(),
    );
    expect(config).toMatchObject({
      services: [{ binding: "ROOMS", service: "meowquiz-rooms" }],
      routes: expect.arrayContaining([{ pattern: "quiz-lc.alxnko.dev", custom_domain: true }]),
      vars: {
        LIFECYCLE_ORIGIN: "https://quiz-lc.alxnko.dev",
        LIBRARY_LIFECYCLE_RECEIVER: "1",
        TEXT_ONLY: "1",
      },
    });
    expect(await Bun.file(new URL("./lifecycle/jobs.ts", import.meta.url)).text()).toContain(
      "removeAccountRooms(",
    );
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
