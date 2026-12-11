import { describe, expect, test } from "bun:test";
import { readRoomMedia } from "./worker";
import type { Env } from "./env";
import { SUB, body, doc, gen, makeLibrary, uidOf } from "./test-harness";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
const HOUR = 3_600_000;

const hexOf = async (b: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");

/** Distinct, valid PNGs: the header is what the library inspects, the tail only changes the hash. */
async function upload(h: ReturnType<typeof makeLibrary>, n: number, sub = SUB): Promise<string> {
  await gen(h.lib, sub); // creates the account row
  const bytes = new Uint8Array([...PNG, n]);
  const sha = await hexOf(bytes);
  const name = `${sha.slice(0, 24)}.png`;
  expect((await h.lib.putMedia(sub, name, bytes, sha)).ok).toBe(true);
  return name;
}

const gcAt = (h: ReturnType<typeof makeLibrary>, name: string): number | null | undefined =>
  (
    h.db.query("SELECT gc_at FROM media WHERE name = ?").get(name) as {
      gc_at: number | null;
    } | null
  )?.gc_at;
const rows = (h: ReturnType<typeof makeLibrary>, name: string): number =>
  (h.db.query("SELECT COUNT(*) AS n FROM media WHERE name = ?").get(name) as { n: number }).n;

describe("room pins: pinMedia", () => {
  test("empty names are a no-op; a bad or missing name pins NOTHING (all or nothing)", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    expect(await h.lib.pinMedia(SUB, "room1", [], 9e15)).toEqual({ ok: true });
    const ghost = `${"0".repeat(24)}.png`;
    expect(await h.lib.pinMedia(SUB, "room1", [a, ghost, "../x.png"], 9e15)).toEqual({
      ok: false,
      code: "MEDIA_MISSING",
      missing: ["../x.png"],
    });
    expect(await h.lib.pinMedia(SUB, "room1", [a, ghost], 9e15)).toEqual({
      ok: false,
      code: "MEDIA_MISSING",
      missing: [ghost],
    });
    expect(h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });
    expect(await h.lib.pinMedia(SUB, "room1", [a, a], 9e15)).toEqual({ ok: true });
    expect(h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 1 });
  });

  test("another account's media is missing for this sub (no cross-account pin)", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    const r = await h.lib.pinMedia("acct_bob", "roomB", [a], 9e15);
    expect(r).toEqual({ ok: false, code: "MEDIA_MISSING", missing: [a] });
  });

  test("pins never move the account's media counters (they are not a second copy)", async () => {
    const h = makeLibrary();
    const [a, b] = [await upload(h, 1), await upload(h, 2)];
    const before = await h.store.account(SUB);
    expect(before?.media_count).toBe(2);
    await h.lib.pinMedia(SUB, "room1", [a, b], 9e15);
    expect(await h.store.account(SUB)).toEqual(before ?? null);
    await h.lib.unpinMedia("room1");
    expect(await h.store.account(SUB)).toEqual(before ?? null);
  });

  test("an erased account is GONE and writes nothing", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    h.db.exec(`INSERT INTO erased_subjects VALUES ('${SUB}', 1)`);
    expect(await h.lib.pinMedia(SUB, "room1", [a], 9e15)).toEqual({ ok: false, code: "GONE" });
    expect(h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });
  });

  test("read-only library throws (rooms answer a retryable 503), nothing is written", async () => {
    const h = makeLibrary({ readOnly: true });
    await expect(h.lib.pinMedia(SUB, "room1", [], 1)).rejects.toThrow();
    await expect(h.lib.unpinMedia("room1")).rejects.toThrow();
  });

  test("the pin rescues a gc-marked row, so a commit can reference it again", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    h.clock.now += 30 * HOUR;
    await h.lib.gc(); // marks the unreferenced object
    expect(gcAt(h, a)).not.toBeNull();
    expect(await h.lib.pinMedia(SUB, "room1", [a], h.clock.now + 40 * HOUR)).toEqual({ ok: true });
    expect(gcAt(h, a)).toBeNull();
    const g = await gen(h.lib);
    const withImage = doc("Img", `see [[img:${a}|m]]`);
    expect((await h.lib.put(SUB, uidOf(1), g, await body(withImage, 0))).ok).toBe(true);
  });
});

describe("room pins: GC", () => {
  test("a pinned, unreferenced object is never marked or deleted; it goes after the pin expires", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    const until = h.clock.now + 40 * HOUR;
    await h.lib.pinMedia(SUB, "room1", [a], until);
    for (let i = 0; i < 4; i += 1) {
      h.clock.now += 10 * HOUR; // up to 40 h: well past the 24 h mark and delete windows
      if (h.clock.now < until) {
        expect(await h.lib.gc()).toBe(0);
        expect(gcAt(h, a)).toBeNull();
        expect(rows(h, a)).toBe(1);
      }
    }
    h.clock.now = until + 1;
    expect(await h.lib.gc()).toBe(0); // pin pruned, object marked
    expect(gcAt(h, a)).not.toBeNull();
    h.clock.now += 25 * HOUR;
    expect(await h.lib.gc()).toBe(1);
    expect(rows(h, a)).toBe(0);
  });

  test("claim guard: a pin that lands between mark and claim wins (gc_at set, pin written)", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    h.clock.now += 30 * HOUR;
    expect(await h.lib.gc()).toBe(0); // marked at T
    h.clock.now += 25 * HOUR; // claim is now due
    // A pin written WITHOUT the rescue (the race: pin lands after the claim SELECT, before the batch)
    h.db.exec(
      `INSERT INTO room_pins VALUES ('room1', '${SUB}', '${a}', ${h.clock.now + 5 * HOUR})`,
    );
    expect(await h.lib.gc()).toBe(0);
    expect(rows(h, a)).toBe(1);
    expect((await h.store.account(SUB))?.media_count).toBe(1);
  });

  test("an expired pin does not protect; unpinMedia drops a room's pins at once", async () => {
    const h = makeLibrary();
    const [a, b] = [await upload(h, 1), await upload(h, 2)];
    await h.lib.pinMedia(SUB, "room1", [a], h.clock.now + HOUR);
    await h.lib.pinMedia(SUB, "room2", [b], h.clock.now + 90 * HOUR);
    await h.lib.unpinMedia("room2");
    expect(h.db.query("SELECT COUNT(*) AS n FROM room_pins WHERE room_id='room2'").get()).toEqual({
      n: 0,
    });
    h.clock.now += 30 * HOUR;
    await h.lib.gc();
    expect(gcAt(h, a)).not.toBeNull(); // pin of room1 expired after 1 h
    expect(gcAt(h, b)).not.toBeNull();
  });

  test("a quiz revision's ref still protects an unpinned object (media_refs path)", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    const g = await gen(h.lib);
    const withImage = doc("Img", `see [[img:${a}|m]]`);
    expect((await h.lib.put(SUB, uidOf(1), g, await body(withImage, 0))).ok).toBe(true);
    await h.lib.pinMedia(SUB, "room1", [a], h.clock.now + HOUR);
    await h.lib.unpinMedia("room1");
    h.clock.now += 60 * HOUR;
    expect(await h.lib.gc()).toBe(0);
    expect(gcAt(h, a)).toBeNull();
  });

  test("an image used only in presenter notes is referenced: GC keeps it, and it counts toward the 64 refs", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    const g = await gen(h.lib);
    const notesOnly = doc("Notes");
    (notesOnly["themes"] as { questions: Record<string, unknown>[] }[])[0]?.questions.push({
      type: "text",
      text: "q2",
      answer: "a2",
      notes: `[[img:${a}]]`,
    });
    expect((await h.lib.put(SUB, uidOf(1), g, await body(notesOnly, 0))).ok).toBe(true);
    h.clock.now += 60 * HOUR;
    expect(await h.lib.gc()).toBe(0);
    expect(gcAt(h, a)).toBeNull();
    const many = doc("Many");
    const theme = (many["themes"] as { questions: Record<string, unknown>[] }[])[0] ?? {
      questions: [],
    };
    theme.questions = Array.from({ length: 65 }, (_, i) => ({
      type: "text",
      text: "q",
      answer: "a",
      notes: `[[img:${String(i).padStart(24, "0")}.png]]`,
    }));
    const refused = await h.lib.put(SUB, uidOf(2), g, await body(many, 0));
    expect(!refused.ok && refused.code).toBe("QUIZ_INVALID");
  });

  test("deletePins removes every pin of an account and no other", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    const b = await upload(h, 2, "acct_bob");
    await h.lib.pinMedia(SUB, "room1", [a], 9e15);
    await h.lib.pinMedia("acct_bob", "room2", [b], 9e15);
    await h.store.deletePins(SUB);
    expect(h.db.query("SELECT sub FROM room_pins").all()).toEqual([{ sub: "acct_bob" }]);
  });
});

describe("room pins: readMedia", () => {
  test("reads the owner's object only; unknown, malformed and erased are null", async () => {
    const h = makeLibrary();
    const a = await upload(h, 1);
    const env = {
      ENVIRONMENT: "test",
      DB: h.d1,
      BLOB: {
        put: async () => undefined,
        get: async (key: string) => {
          const b = await h.blob.get(key);
          return b ? { arrayBuffer: async () => b.buffer as ArrayBuffer } : null;
        },
        list: async () => ({ objects: [] }),
        delete: async () => undefined,
      },
    } as unknown as Env;
    const ok = await readRoomMedia(env, SUB, a);
    expect(ok?.type).toBe("image/png");
    expect(ok?.bytes).toBe(PNG.length + 1);
    expect(new Uint8Array(await new Response(ok?.body).arrayBuffer()).length).toBe(PNG.length + 1);
    expect(await readRoomMedia(env, "acct_bob", a)).toBeNull();
    expect(await readRoomMedia(env, SUB, "../etc.png")).toBeNull();
    expect(await readRoomMedia(env, SUB, `${"0".repeat(24)}.png`)).toBeNull();
    h.db.exec(`INSERT INTO erased_subjects VALUES ('${SUB}', 1)`);
    expect(await readRoomMedia(env, SUB, a)).toBeNull();
  });
});
