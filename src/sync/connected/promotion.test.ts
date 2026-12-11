import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../../contracts/storage";
import { createBlankQuiz } from "../../core/quiz";
import { GameSession } from "../../core/session";
import { exportBackup, restoreBackup } from "../../services/backup";
import { MemoryStorage } from "../../services/memory";
import { ApiError, type DeviceCreds } from "./api";
import {
  PROMOTION_FILE,
  beginPromotion,
  cancelPromotion,
  forkLocally,
  readPromotion,
  runPromotion,
  type PromotionDeps,
} from "./promotion";
import { promotionDeps } from "./promotion-deps";

function game(): GameSession {
  const g = GameSession.create(createBlankQuiz("Q"), ["A", "B"]);
  g.startTimer(30, 1000);
  return g;
}

/** A fake server that is idempotent on (key, token) like registry `claimCreate`. */
function fake(storage: MemoryStorage) {
  const rooms = new Map<string, string>(); // key -> token
  const closed: string[] = [];
  const script: Array<unknown> = []; // errors thrown AFTER the room exists (lost ack) or before
  const state = { saved: null as DeviceCreds | null, writeFails: false };
  const deps: PromotionDeps = {
    storage,
    create: async (b) => {
      const known = rooms.get(b.key);
      if (known !== undefined && known !== b.token) throw new ApiError(409, "CONFLICT");
      const next = script.shift();
      if (next instanceof ApiError && next.code !== "LOST") throw next; // refused before creating
      if (rooms.size >= 2 && known === undefined) throw new ApiError(409, "ROOM_LIMIT");
      rooms.set(b.key, b.token);
      if (next instanceof ApiError) throw new ApiError(0, "NETWORK"); // created, answer lost
      return { roomId: `room-${b.key}`, deviceId: "d", token: b.token };
    },
    saveCreds: (c) => {
      state.saved = c;
    },
    closeRoom: async (c) => {
      closed.push(c.roomId);
      return true;
    },
  };
  return { deps, rooms, closed, script, state };
}

describe("promotion (design 5.2)", () => {
  test("begin stops the timer, keeps the save and records pending; a second click reuses the record", async () => {
    const s = new MemoryStorage();
    const g = game();
    const a = await beginPromotion(s, g);
    const b = await beginPromotion(s, g);
    expect(b.key).toBe(a.key);
    expect(a.state).toBe("pending");
    expect(g.timerRunning).toBe(false);
    expect(await s.readText(DATA_LAYOUT.session)).not.toBeNull();
  });

  test("success writes creds, marks transferred, keeps the original save", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    const r = await runPromotion(f.deps);
    expect(r.kind).toBe("transferred");
    expect(f.state.saved?.roomId).toMatch(/^room-/);
    expect((await readPromotion(s))?.state).toBe("transferred");
    expect(await s.readText(DATA_LAYOUT.session)).not.toBeNull();
  });

  test("lost ack: the retry returns the same room, one room in total", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(0, "LOST"));
    expect((await runPromotion(f.deps)).kind).toBe("pending");
    expect((await readPromotion(s))?.state).toBe("pending");
    expect((await runPromotion(f.deps)).kind).toBe("transferred");
    expect(f.rooms.size).toBe(1);
  });

  test("crash after the room ack, before `transferred`: replay is idempotent", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    const original = s.writeTextAtomic.bind(s);
    s.writeTextAtomic = async (path, text) => {
      if (path === PROMOTION_FILE && text.includes("transferred")) throw new Error("crash");
      return original(path, text);
    };
    expect((await runPromotion(f.deps)).kind).toBe("pending"); // thrown write -> not definitive
    s.writeTextAtomic = original;
    expect((await readPromotion(s))?.state).toBe("pending");
    expect((await runPromotion(f.deps)).kind).toBe("transferred");
    expect(f.rooms.size).toBe(1);
  });

  test("double click runs one create", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    const [a, b] = await Promise.all([runPromotion(f.deps), runPromotion(f.deps)]);
    expect(a).toBe(b);
    expect(f.rooms.size).toBe(1);
  });

  test("offline stays pending and keeps the same key", async () => {
    const s = new MemoryStorage();
    const rec = await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(0, "NETWORK"));
    expect((await runPromotion(f.deps)).kind).toBe("pending");
    expect((await readPromotion(s))?.key).toBe(rec.key);
  });

  test("a definitive refusal (ROOM_LIMIT) clears the record and keeps the editable save", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(409, "ROOM_LIMIT"));
    const r = await runPromotion(f.deps);
    expect(r.kind).toBe("refused");
    expect(await readPromotion(s)).toBeNull();
    expect(await s.readText(DATA_LAYOUT.session)).not.toBeNull();
  });

  test("server 5xx and 429 stay pending", async () => {
    for (const status of [503, 429]) {
      const s = new MemoryStorage();
      await beginPromotion(s, game());
      const f = fake(s);
      f.script.push(new ApiError(status, "X"));
      expect((await runPromotion(f.deps)).kind).toBe("pending");
    }
  });

  test("a save that changed under a pending record drops to none", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const other = GameSession.create(createBlankQuiz("Other"), ["A", "B"]);
    await s.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(other.toState()));
    expect((await runPromotion(fake(s).deps)).kind).toBe("changed");
    expect(await readPromotion(s)).toBeNull();
  });

  test("a re-save of the same state (new write time) still matches", async () => {
    const s = new MemoryStorage();
    const g = game();
    await beginPromotion(s, g);
    await s.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(g.toState(Date.now() + 99_999)));
    expect((await runPromotion(fake(s).deps)).kind).toBe("transferred");
  });

  test("cancel with a room that exists closes it; unreachable leaves an orphan note", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(0, "LOST")); // room created, answer lost
    await runPromotion(f.deps);
    expect(await cancelPromotion(f.deps)).toEqual({ orphan: false });
    expect(f.closed).toHaveLength(1);
    expect(await readPromotion(s)).toBeNull();

    const s2 = new MemoryStorage();
    await beginPromotion(s2, game());
    const f2 = fake(s2);
    f2.script.push(new ApiError(0, "NETWORK"));
    expect(await cancelPromotion(f2.deps)).toEqual({ orphan: true });
    expect(await readPromotion(s2)).toBeNull();
  });

  test("fork deletes only a transferred record; the save stays", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    await forkLocally(s);
    expect((await readPromotion(s))?.state).toBe("pending"); // pending is not forkable
    await runPromotion(fake(s).deps);
    await forkLocally(s);
    expect(await readPromotion(s)).toBeNull();
    expect(await s.readText(DATA_LAYOUT.session)).not.toBeNull();
  });

  test("begin never replays a stale transferred record or another game's pending key (I1)", async () => {
    const s = new MemoryStorage();
    const first = await beginPromotion(s, game());
    await runPromotion(fake(s).deps); // -> transferred
    const next = GameSession.create(createBlankQuiz("Other"), ["A", "B"]);
    const fresh = await beginPromotion(s, next);
    expect(fresh.key).not.toBe(first.key);
    expect(fresh.state).toBe("pending");
    const third = await beginPromotion(s, GameSession.create(createBlankQuiz("Third"), ["A", "B"]));
    expect(third.key).not.toBe(fresh.key); // pending of a different game is replaced too
  });

  test("a 401 keeps the record pending (an earlier create may have succeeded) (I3)", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(401, "UNAUTHENTICATED"));
    expect((await runPromotion(f.deps)).kind).toBe("pending");
    expect((await readPromotion(s))?.state).toBe("pending");
  });

  test("QUIZ_HAS_MEDIA is still a definitive refusal that clears the record", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(409, "QUIZ_HAS_MEDIA"));
    expect((await runPromotion(f.deps)).kind).toBe("refused");
    expect(await readPromotion(s)).toBeNull();
    expect(await s.readText(DATA_LAYOUT.session)).not.toBeNull();
  });

  test("MEDIA_MISSING: upload the missing names, retry the SAME key and token, one room", async () => {
    const s = new MemoryStorage();
    const rec = await beginPromotion(s, game());
    const f = fake(s);
    const uploads: string[][] = [];
    f.script.push(new ApiError(409, "MEDIA_MISSING", ["a".repeat(24) + ".webp"]));
    f.deps.uploadMissing = async (missing) => {
      uploads.push(missing);
      return true;
    };
    const r = await runPromotion(f.deps);
    expect(r.kind).toBe("transferred");
    expect(uploads).toEqual([["a".repeat(24) + ".webp"]]);
    expect([...f.rooms.keys()]).toEqual([rec.key]);
    expect(f.rooms.get(rec.key)).toBe(rec.ownerToken);
  });

  test("the shared deps (used by the moved-online banner retry) upload missing media from this device, then the SAME key completes", async () => {
    const s = new MemoryStorage();
    const g = GameSession.create({ ...createBlankQuiz("Q"), id: "q1" }, ["A", "B"]);
    const rec = await beginPromotion(s, g);
    const name = "a".repeat(24) + ".webp";
    await s.writeBytesAtomic(`${DATA_LAYOUT.media}/q1/${name}`, new Uint8Array([1, 2, 3]));
    const puts: string[] = [];
    const f = fake(s);
    const real = promotionDeps({ sub: "u", headers: () => ({}) } as never, s, {
      putMedia: async (n) => (puts.push(n), { ok: true, value: { created: true } }) as never,
    });
    const uploadMissing = real.uploadMissing;
    if (!uploadMissing) throw new Error("promotionDeps must supply uploadMissing");
    f.script.push(new ApiError(409, "MEDIA_MISSING", [name]));
    const r = await runPromotion({ ...f.deps, uploadMissing });
    expect(r.kind).toBe("transferred");
    expect(puts).toEqual([name]);
    expect([...f.rooms.keys()]).toEqual([rec.key]);
  });

  test("MEDIA_MISSING with a failed upload stays pending with the same key (never refused)", async () => {
    const s = new MemoryStorage();
    const rec = await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(409, "MEDIA_MISSING", ["x.webp"]));
    f.deps.uploadMissing = async () => false;
    expect((await runPromotion(f.deps)).kind).toBe("pending");
    expect((await readPromotion(s))?.key).toBe(rec.key);
    expect(f.rooms.size).toBe(0);
  });

  test("MEDIA_MISSING is uploaded once per run: a second miss is pending, not a loop", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(
      new ApiError(409, "MEDIA_MISSING", ["x.webp"]),
      new ApiError(409, "MEDIA_MISSING", ["x.webp"]),
    );
    let calls = 0;
    f.deps.uploadMissing = async () => ++calls > 0;
    expect((await runPromotion(f.deps)).kind).toBe("pending");
    expect(calls).toBe(1);
  });

  test("cancel after MEDIA_MISSING reports no orphan (no room was made)", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    f.script.push(new ApiError(409, "MEDIA_MISSING", ["x.webp"]));
    expect(await cancelPromotion(f.deps)).toEqual({ orphan: false });
    expect(await readPromotion(s)).toBeNull();
  });

  test("cancel waits for an in-flight run and leaves no orphan note after a definitive refusal", async () => {
    const s = new MemoryStorage();
    await beginPromotion(s, game());
    const f = fake(s);
    const running = runPromotion(f.deps);
    const cancelled = cancelPromotion(f.deps);
    await running;
    await cancelled;
    // The run finished first, so the room exists and the record is consistently `transferred`
    // (never a cleared record next to a live room); cancel then has nothing pending to undo.
    expect((await readPromotion(s))?.state).toBe("transferred");
    expect(f.rooms.size).toBe(1);

    const s2 = new MemoryStorage();
    await beginPromotion(s2, game());
    const f2 = fake(s2);
    f2.script.push(new ApiError(409, "ROOM_LIMIT"));
    expect(await cancelPromotion(f2.deps)).toEqual({ orphan: false });
  });
});

describe("backup restore and the promotion record", () => {
  test("a restored save drops a stale transferred record (it would hide the save) but keeps a pending one", async () => {
    const storage = new MemoryStorage();
    await storage.writeTextAtomic(DATA_LAYOUT.session, JSON.stringify(game().toState(0)));
    const archive = (await exportBackup(storage)).bytes;
    const record = { v: 1, key: "k", ownerToken: "o", sessionHash: "h", at: 1 };
    await storage.writeTextAtomic(
      PROMOTION_FILE,
      JSON.stringify({ ...record, state: "transferred" }),
    );
    await restoreBackup(storage, archive);
    expect(await readPromotion(storage)).toBeNull();
    await storage.writeTextAtomic(PROMOTION_FILE, JSON.stringify({ ...record, state: "pending" }));
    await restoreBackup(storage, archive);
    expect((await readPromotion(storage))?.state).toBe("pending");
  });
});
