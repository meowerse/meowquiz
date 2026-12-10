import { describe, expect, test } from "bun:test";
import { ApiError } from "./api";
import { startFromRevision } from "./revision-start";

const auth = { sub: "s", headers: () => ({}) };
const ok = { ok: true as const, value: { head: {} as never, rev: 3, doc: { title: "Q" } } };

describe("start from a saved revision (design 5.3)", () => {
  test("fetches rev n, creates without a seed, and reuses key+token after a lost answer", async () => {
    const seen: Array<{ doc: unknown; seed: unknown; key: string; token: string }> = [];
    let fail = true;
    const create = async (
      _a: unknown,
      doc: unknown,
      _t: string[],
      seed: unknown,
      retry?: { key: string; token: string },
    ) => {
      seen.push({ doc, seed, key: retry?.key ?? "", token: retry?.token ?? "" });
      if (fail) {
        fail = false;
        throw new ApiError(0, "NETWORK");
      }
      return { roomId: "r", deviceId: "d", token: retry?.token ?? "" };
    };
    const gets: Array<[string, number | undefined]> = [];
    const api = { get: async (uid: string, rev?: number) => (gets.push([uid, rev]), ok) };
    await expect(startFromRevision(api, auth, "q1", 3, create as never)).rejects.toThrow();
    const creds = await startFromRevision(api, auth, "q1", 3, create as never);
    expect(gets).toEqual([
      ["q1", 3],
      ["q1", 3],
    ]);
    expect(seen[0]?.seed).toBeUndefined();
    expect(seen[1]?.key).toBe(seen[0]?.key ?? "x");
    expect(seen[1]?.token).toBe(seen[0]?.token ?? "x");
    expect(creds.roomId).toBe("r");
  });

  test("a definitive refusal spends the attempt; a failed fetch surfaces its code", async () => {
    const keys: string[] = [];
    const create = async (
      _a: unknown,
      _d: unknown,
      _t: string[],
      _s: unknown,
      r?: { key: string },
    ) => {
      keys.push(r?.key ?? "");
      throw new ApiError(409, "ROOM_LIMIT");
    };
    const api = { get: async () => ok };
    await expect(startFromRevision(api, auth, "q2", 1, create as never)).rejects.toThrow(
      "ROOM_LIMIT",
    );
    await expect(startFromRevision(api, auth, "q2", 1, create as never)).rejects.toThrow(
      "ROOM_LIMIT",
    );
    expect(keys[0]).not.toBe(keys[1]);
    const bad = { get: async () => ({ ok: false as const, status: 0, code: "NETWORK" as const }) };
    await expect(startFromRevision(bad, auth, "q3", 1, create as never)).rejects.toThrow("NETWORK");
  });
});
