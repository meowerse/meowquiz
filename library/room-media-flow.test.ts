/**
 * The whole room-media path across the real pieces (no Cloudflare): the rooms Worker `app`, a real
 * `RoomCore` per room, the real Registry core, and the REAL library (`Library` + D1 store +
 * `readRoomMedia`) behind the SESSION binding. Only the Durable Object shell is a thin fake.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Env as RoomsEnv, Namespace } from "../rooms/env";
import { RegistryCore } from "../rooms/registry-core";
import { RoomCore } from "../rooms/room-core";
import { testEnv } from "../rooms/test-sql";
import { app } from "../rooms/worker";
import type { Env as LibraryEnv } from "./env";
import { makeLibrary } from "./test-harness";
import { readRoomMedia } from "./worker";

const ORIGIN = "https://app.test";
const SUB = "acct_alice";
const KEY = "k".repeat(22);
const TOKEN = "t".repeat(43);
const HOUR = 3_600_000;
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

const hexOf = async (b: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");

async function image(n: number): Promise<{ name: string; bytes: Uint8Array; sha: string }> {
  const bytes = new Uint8Array([...PNG, n]);
  const sha = await hexOf(bytes);
  return { name: `${sha.slice(0, 24)}.png`, bytes, sha };
}

afterEach(() => setSystemTime());

async function rig() {
  const h = makeLibrary();
  setSystemTime(new Date(h.clock.now)); // the Worker's Date.now() and the library clock agree
  await h.lib.changes(SUB, { since: null, full: false, after: "", gen: "" }); // creates the account

  const q = await image(1);
  const a = await image(2);
  const n = await image(3);
  const upload = async (...imgs: (typeof q)[]) => {
    for (const i of imgs) expect((await h.lib.putMedia(SUB, i.name, i.bytes, i.sha)).ok).toBe(true);
  };

  const libraryEnv = {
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
  } as unknown as LibraryEnv;

  const db = new Database(":memory:");
  const registry = new RegistryCore(testEnv(db, h.clock));
  const cores = new Map<string, RoomCore>();
  let next = 0;
  const regNs: Namespace = {
    idFromName: () => "reg",
    idFromString: () => "x",
    newUniqueId: () => ({ toString: () => "x" }),
    get: () => ({
      fetch: async (_i, init) => {
        const { m, a: args } = JSON.parse(String(init?.body)) as { m: string; a: unknown[] };
        const fn = (registry as unknown as Record<string, (...x: unknown[]) => unknown>)[m];
        return Response.json(fn?.apply(registry, args) ?? null);
      },
    }),
  };
  /** A thin Room shell over the real core: create and the media decision, nothing else. */
  const roomNs: Namespace = {
    idFromName: () => "room",
    idFromString: (id) => id,
    newUniqueId: () => ({ toString: () => `room-${(next += 1)}` }),
    get: (id) => ({
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const path = new URL(request.url).pathname;
        const roomId = String(id);
        let core = cores.get(roomId);
        if (!core) {
          core = new RoomCore(testEnv(new Database(":memory:"), { now: h.clock.now }));
          cores.set(roomId, core);
        }
        const body = await request.text();
        if (path === "/create") {
          const made = core.createRoom(
            body,
            request.headers.get("x-room-sub") ?? "",
            request.headers.get("x-room-sref") ?? "",
            request.headers.get("x-device-token") ?? "",
          );
          return made.ok
            ? Response.json({ deviceId: made.deviceId, roomId }, { status: 201 })
            : Response.json({ error: made.code });
        }
        const { token, name } = JSON.parse(body) as { token: string; name: string };
        const device = core.authenticate(token);
        if (!device) return Response.json({ error: "FORBIDDEN" });
        const access = core.mediaAccess(device.deviceId, name);
        return Response.json(access.ok ? { ownerSub: access.ownerSub } : { error: access.code });
      },
    }),
  };

  const unpinned: string[] = [];
  const env: RoomsEnv = {
    ROOM: roomNs,
    REGISTRY: regNs,
    ENVIRONMENT: "production",
    ROOM_AUTH: "bff",
    ALLOWED_ORIGINS: ORIGIN,
    SESSION: {
      resolve: async () => ({ ok: true, sub: SUB, authTime: 1, createdAt: 1, sref: "sref" }),
      check: async () => ({}),
      pinMedia: (sub, roomId, names, until) => h.lib.pinMedia(sub, roomId, names, until),
      unpinMedia: async (roomId) => {
        unpinned.push(roomId);
        await h.lib.unpinMedia(roomId);
      },
      readMedia: (sub, name) => readRoomMedia(libraryEnv, sub, name),
    },
  };

  const create = (quiz: unknown, key = KEY) =>
    app.request(
      "/api/rooms",
      {
        method: "POST",
        headers: {
          cookie: "__Host-mq_sid=abc",
          origin: ORIGIN,
          "x-mq-csrf": "1",
          "x-device-token": TOKEN,
        },
        body: JSON.stringify({ quiz, createKey: key }),
      },
      env,
    );
  const read = (roomId: string, token: string, name: string) =>
    app.request(
      `/api/rooms/${roomId}/media/${name}`,
      { headers: { "x-device-token": token } },
      env,
    );
  return { h, q, a, n, upload, env, create, read, cores, unpinned, registry, libraryEnv };
}

const quizWith = (q: string, a: string, n: string) => ({
  schema: 2,
  title: "Media",
  version: "1",
  themes: [
    {
      name: "T",
      questions: [
        {
          type: "text",
          text: `look [[img:${q}|m]]`,
          answer: `it is [[img:${a}|m]]`,
          notes: `[[img:${n}]]`,
        },
      ],
    },
  ],
});

const gcAt = (h: Awaited<ReturnType<typeof rig>>["h"], name: string): number | null | undefined =>
  (
    h.db.query("SELECT gc_at FROM media WHERE name = ?").get(name) as {
      gc_at: number | null;
    } | null
  )?.gc_at;

describe("room media across the real library", () => {
  test("MEDIA_MISSING -> upload -> retry with the same key creates ONE room; pins protect it from GC", async () => {
    const r = await rig();
    const quiz = quizWith(r.q.name, r.a.name, r.n.name);
    const first = await r.create(quiz);
    expect(first.status).toBe(409);
    const missing = ((await first.json()) as { missing: string[] }).missing;
    expect(missing.toSorted()).toEqual([r.q.name, r.a.name, r.n.name].toSorted());
    expect(r.cores.size).toBe(0); // no Room yet, no pins
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });

    await r.upload(r.q, r.a, r.n);
    const again = await r.create(quiz);
    expect(again.status).toBe(201);
    const { roomId } = (await again.json()) as { roomId: string };
    expect(r.cores.size).toBe(1);
    expect(
      r.h.db.query("SELECT COUNT(*) AS n FROM room_pins WHERE room_id = ?").get(roomId),
    ).toEqual({ n: 3 });

    // A game of 3 days: unreferenced media that are pinned are never collected while the room lives
    r.h.clock.now += 20 * HOUR;
    for (let i = 0; i < 3; i += 1) await r.h.lib.gc();
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM media").get()).toEqual({ n: 3 });
  });

  test("GC racing room creation: media already marked by GC are rescued by the pin", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    r.h.clock.now += 30 * HOUR;
    setSystemTime(new Date(r.h.clock.now));
    await r.h.lib.gc(); // marks all three (old, unreferenced, unpinned)
    expect(gcAt(r.h, r.q.name)).not.toBeNull();
    const created = await r.create(quizWith(r.q.name, r.a.name, r.n.name));
    expect(created.status).toBe(201);
    expect(gcAt(r.h, r.q.name)).toBeNull();
    r.h.clock.now += 25 * HOUR; // the claim would now be due
    expect(await r.h.lib.gc()).toBe(0);
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM media").get()).toEqual({ n: 3 });
  });

  test("the reveal rule over HTTP: audience answer image 403 before reveal, 200 after; notes never; owner all", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    const created = await r.create(quizWith(r.q.name, r.a.name, r.n.name));
    const { roomId, deviceId } = (await created.json()) as { roomId: string; deviceId: string };
    const core = r.cores.get(roomId);
    if (!core) throw new Error("no core");
    const owner = (name: string) => r.read(roomId, TOKEN, name);

    const minted = core.handleFrame(
      deviceId,
      JSON.stringify({ t: "admin", id: crypto.randomUUID(), a: { type: "mint", kind: "viewer" } }),
    );
    const op = minted.registry?.[0];
    if (!op || op.op !== "register") throw new Error(`no code ${minted.reply.join()}`);
    const joined = core.redeemViewer(op.code);
    if (!joined.ok) throw new Error(joined.code);
    const audience = (name: string) => r.read(roomId, joined.token, name);
    const drive = (c: unknown) => {
      const snap = JSON.parse(core.snapshot(deviceId)) as { rev: number; epoch: number };
      const out = core.handleFrame(
        deviceId,
        JSON.stringify({ t: "cmd", id: crypto.randomUUID(), rev: snap.rev, epoch: snap.epoch, c }),
      );
      expect((JSON.parse(out.reply[0] ?? "{}") as { t: string }).t).toBe("ack");
    };

    expect((await audience(r.q.name)).status).toBe(403); // idle
    drive({ type: "select_question", theme: 0, question: 0 });
    const shown = await audience(r.q.name);
    expect(shown.status).toBe(200);
    expect([...new Uint8Array(await shown.arrayBuffer())]).toEqual([...r.q.bytes]);
    expect(shown.headers.get("cache-control")).toBe("private, max-age=3600");
    expect((await audience(r.a.name)).status).toBe(403); // THE CORRECT ANSWER: not before reveal
    expect((await audience(r.n.name)).status).toBe(403);
    expect((await owner(r.a.name)).status).toBe(200); // the operator device sees it
    expect((await owner(r.n.name)).status).toBe(200);
    drive({ type: "reveal_answer" });
    expect((await audience(r.a.name)).status).toBe(200); // after reveal
    expect((await audience(r.n.name)).status).toBe(403); // notes: never
    expect((await audience(`${"f".repeat(24)}.png`)).status).toBe(403); // unrelated image
    expect((await r.read(roomId, "z".repeat(43), r.q.name)).status).toBe(403); // unknown device
  });

  test("a media object deleted from the pool after the room started is a 404, not a leak or a crash", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    const created = await r.create(quizWith(r.q.name, r.a.name, r.n.name));
    const { roomId } = (await created.json()) as { roomId: string };
    r.h.db.exec(`DELETE FROM media WHERE name = '${r.n.name}'`);
    expect((await r.read(roomId, TOKEN, r.n.name)).status).toBe(404);
    expect((await r.read(roomId, TOKEN, r.q.name)).status).toBe(200);
  });

  test("failure after the pin but before the Room: the pins expire and the media become collectable", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    // the Room refuses (e.g. the quiz is invalid for it): the Worker unpins and frees the slot
    const bad = quizWith(r.q.name, r.a.name, r.n.name);
    bad.themes[0]?.questions.push({
      type: "choice",
      text: "x",
      options: ["a", "b"],
      correct: 9, // wire-valid, refused by the Room's own validation AFTER the pin
    } as never);
    expect((await r.create(bad)).status).toBe(422);
    expect(r.unpinned).toEqual(["room-1"]); // the pin happened (names were valid), then it was undone
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });
    // a lost unpin (Worker crash) is covered by `until`: it expires and the cron prunes it
    await r.h.lib.pinMedia(SUB, "orphan-room", [r.q.name], r.h.clock.now + 24 * HOUR + 10 * 60_000);
    r.h.clock.now += 30 * HOUR;
    await r.h.lib.gc();
    r.h.clock.now += 25 * HOUR;
    expect(await r.h.lib.gc()).toBe(3);
  });

  test("a text-only quiz never touches the pool", async () => {
    const r = await rig();
    const plain = {
      schema: 2,
      title: "Plain",
      version: "1",
      themes: [{ name: "T", questions: [{ type: "text", text: "q", answer: "a" }] }],
    };
    expect((await r.create(plain)).status).toBe(201);
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });
  });
});

describe("room media races", () => {
  test("create room vs delete the source quiz: the pinned media stays until the pin expires", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    const quiz = quizWith(r.q.name, r.a.name, r.n.name);
    const gen = (
      (await r.h.lib.changes(SUB, { since: null, full: false, after: "", gen: "" })) as {
        value: { gen: string };
      }
    ).value.gen;
    const { contentHash } = await import("../src/core/content-hash");
    const put = await r.h.lib.put(
      SUB,
      "q_" + "1".padStart(32, "0"),
      gen,
      JSON.stringify({ baseRev: 0, hash: await contentHash(quiz), doc: quiz }),
    );
    expect(put.ok).toBe(true);
    const created = await r.create(quiz);
    expect(created.status).toBe(201);
    // the owner deletes the library quiz right after (or while) the room starts
    expect((await r.h.lib.remove(SUB, "q_" + "1".padStart(32, "0"), 1, gen)).ok).toBe(true);
    r.h.clock.now += 30 * HOUR;
    for (let i = 0; i < 3; i += 1) await r.h.lib.gc();
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM media").get()).toEqual({ n: 3 });
    // the room itself ends: unpin, and only then does GC collect
    await r.h.lib.unpinMedia("room-1");
    r.h.clock.now += 1; // mark
    await r.h.lib.gc();
    r.h.clock.now += 25 * HOUR;
    expect(await r.h.lib.gc()).toBe(3);
  });

  test("upload vs GC: a re-upload of a gc-marked object revives it and the claim cannot delete it", async () => {
    const r = await rig();
    await r.upload(r.q);
    r.h.clock.now += 30 * HOUR;
    await r.h.lib.gc();
    expect(gcAt(r.h, r.q.name)).not.toBeNull();
    r.h.clock.now += 25 * HOUR; // the claim is due
    await r.upload(r.q); // the client's retry lands first
    expect(gcAt(r.h, r.q.name)).toBeNull();
    expect(await r.h.lib.gc()).toBe(0);
    expect((await r.h.store.account(SUB))?.media_count).toBe(1);
  });

  test("close room vs fetch: reads before the close work, after it nothing is served, unpin is idempotent", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    const created = await r.create(quizWith(r.q.name, r.a.name, r.n.name));
    const { roomId } = (await created.json()) as { roomId: string };
    expect((await r.read(roomId, TOKEN, r.q.name)).status).toBe(200);
    r.cores.get(roomId)?.markClosed();
    const after = await r.read(roomId, TOKEN, r.q.name);
    expect(after.status).not.toBe(200);
    expect(new Uint8Array(await after.arrayBuffer()).length).toBeLessThan(PNG.length); // no image bytes
    await r.h.lib.unpinMedia(roomId);
    await r.h.lib.unpinMedia(roomId);
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });
  });

  test("delete account vs read pinned media: reads are denied at once and the pin cleanup completes (RPC or cron)", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    const created = await r.create(quizWith(r.q.name, r.a.name, r.n.name));
    const { roomId } = (await created.json()) as { roomId: string };
    expect((await r.read(roomId, TOKEN, r.q.name)).status).toBe(200);
    r.h.db.exec(`INSERT INTO erased_subjects VALUES ('${SUB}', 1)`);
    expect(await readRoomMedia(r.libraryEnv, SUB, r.q.name)).toBeNull();
    expect((await r.read(roomId, TOKEN, r.q.name)).status).toBe(404); // denied, no bytes
    r.h.db.exec(`DELETE FROM accounts WHERE sub = '${SUB}'`); // what the purge's D1 sweep does
    // Phase B lost: the cron repairs it
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 3 });
    await r.h.lib.gc();
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 0 });
    // Phase B delivered: the explicit call deletes too (and only this account's pins)
    const other = await r.h.lib.pinMedia(SUB, "room-z", [r.q.name], r.h.clock.now + HOUR);
    expect(other.ok).toBe(false); // erased accounts cannot pin
    await r.h.lib.deletePins(SUB);
  });

  test("retry create after a lost response: same room, one Room, pins and owner rows not duplicated", async () => {
    const r = await rig();
    await r.upload(r.q, r.a, r.n);
    const quiz = quizWith(r.q.name, r.a.name, r.n.name);
    const first = await r.create(quiz);
    const { roomId } = (await first.json()) as { roomId: string };
    const before = await r.h.store.account(SUB);
    const again = await r.create(quiz); // the answer was lost; the client retries the same key
    expect(again.status).toBe(201);
    expect(((await again.json()) as { roomId: string }).roomId).toBe(roomId);
    expect(r.cores.size).toBe(1);
    expect(r.h.db.query("SELECT COUNT(*) AS n FROM room_pins").get()).toEqual({ n: 3 });
    expect(r.registry.owned(SUB)).toEqual([roomId]);
    expect(await r.h.store.account(SUB)).toEqual(before ?? null); // quota counters did not move
  });

  test("an abandoned MEDIA_MISSING create expires in minutes and never wedges the 2-room limit", async () => {
    const r = await rig();
    const quiz = quizWith(r.q.name, r.a.name, r.n.name);
    expect((await r.create(quiz, "a".repeat(22))).status).toBe(409); // upload never happens
    const plain = {
      schema: 2,
      title: "Plain",
      version: "1",
      themes: [{ name: "T", questions: [{ type: "text", text: "q", answer: "a" }] }],
    };
    expect((await r.create(plain, "b".repeat(22))).status).toBe(201);
    expect((await r.create(plain, "c".repeat(22))).status).toBe(409 /* ROOM_LIMIT */);
    r.h.clock.now += 16 * 60_000;
    setSystemTime(new Date(r.h.clock.now));
    expect((await r.create(plain, "c".repeat(22))).status).toBe(201);
  });
});
