import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { forgetStored, listStored, readStored, writeStored } from "./stored";

const mem = new Map<string, string>();
beforeEach(() => {
  mem.clear();
  Object.assign(globalThis, {
    localStorage: {
      get length() {
        return mem.size;
      },
      key: (i: number) => [...mem.keys()][i] ?? null,
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    },
  });
});
afterEach(() => Reflect.deleteProperty(globalThis, "localStorage"));

const rec = (roomId: string, createdAt: number, sub?: string) => ({
  roomId,
  deviceId: `d-${roomId}`,
  token: `t-${roomId}`,
  createdAt,
  ...(sub ? { sub } : {}),
});

describe("per-room device credentials", () => {
  test("a second room never overwrites the first; newest is the default; forget removes only one", () => {
    writeStored(rec("r1", 1, "a"));
    writeStored(rec("r2", 2, "a"));
    expect(listStored("a").map((r) => r.roomId)).toEqual(["r2", "r1"]);
    expect(readStored(undefined, "a")?.roomId).toBe("r2");
    expect(readStored("r1", "a")?.token).toBe("t-r1");
    forgetStored("r2");
    expect(listStored("a").map((r) => r.roomId)).toEqual(["r1"]);
  });

  test("another account never sees a record; records without an account stay visible", () => {
    writeStored(rec("r1", 1, "a"));
    writeStored(rec("r2", 2, "b"));
    writeStored(rec("r3", 3));
    expect(listStored("a").map((r) => r.roomId)).toEqual(["r3", "r1"]);
    expect(readStored("r2", "a")).toBeNull();
  });

  test("the old single key is moved once without loss and never over a newer per-room record", () => {
    mem.set("meowquiz:room", JSON.stringify(rec("r1", 1)));
    expect(readStored("r1")?.token).toBe("t-r1");
    expect(mem.has("meowquiz:room")).toBe(false);
    mem.set("meowquiz:room", JSON.stringify({ ...rec("r1", 1), token: "stale" }));
    expect(readStored("r1")?.token).toBe("t-r1");
    expect(mem.has("meowquiz:room")).toBe(false);
  });

  test("an unreadable old key is left in place, not deleted", () => {
    mem.set("meowquiz:room", "{broken");
    expect(listStored()).toEqual([]);
    expect(mem.get("meowquiz:room")).toBe("{broken");
  });
});

describe("/remote lists only the signed-in account's rooms", () => {
  test("another account's record is neither listed nor opened by id; sub-less legacy records stay visible", () => {
    writeStored(rec("mine", 3, "alice"));
    writeStored(rec("theirs", 2, "bob"));
    writeStored(rec("legacy", 1));
    expect(listStored("alice").map((r) => r.roomId)).toEqual(["mine", "legacy"]);
    expect(readStored("theirs", "alice")).toBeNull();
    expect(readStored(undefined, "bob")?.roomId).toBe("theirs");
  });

  test("signed out (no sub) sees only the records without a sub", () => {
    writeStored(rec("mine", 3, "alice"));
    writeStored(rec("legacy", 1));
    expect(listStored().map((r) => r.roomId)).toEqual(["legacy"]);
    expect(readStored("mine")).toBeNull();
  });
});
