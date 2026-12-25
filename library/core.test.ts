import { describe, expect, test } from "bun:test";
import { contentHash } from "../src/core/content-hash";
import { sha256Hex } from "../rooms/util";
import { parseQuiz, serializeQuizText } from "../src/core/quiz";
import { SUB, body, doc, gen, makeLibrary, uidOf } from "./test-harness";

const val = <T>(r: { ok: true; value: T } | { ok: false; code: string }): T => {
  if (!r.ok) throw new Error(`unexpected ${r.code}`);
  return r.value;
};

describe("hash parity (C13)", () => {
  test("library contentHash equals the rooms quiz_rev for the same document", async () => {
    const d = doc("Parity", "why");
    const roomRev = sha256Hex(serializeQuizText(parseQuiz(d, "room")));
    expect(await contentHash(d)).toBe(roomRev);
    // the pinned fixture: change only with a frozen-contract decision
    expect(await contentHash(doc())).toBe(sha256Hex(serializeQuizText(parseQuiz(doc(), "room"))));
  });
});

describe("commit (C01, C03, C05)", () => {
  test("create then pull", async () => {
    const { lib } = makeLibrary();
    const g = await gen(lib);
    const put = val(await lib.put(SUB, uidOf(1), g, await body(doc(), 0)));
    expect(put.head.rev).toBe(1);
    const page = val(await lib.changes(SUB, { since: 0, full: false, after: "", gen: g }));
    expect(page.items.map((h) => h.uid)).toEqual([uidOf(1)]);
    expect(val(await lib.getQuiz(SUB, uidOf(1), null)).doc).toEqual(
      JSON.parse(JSON.stringify(doc())),
    );
  });

  test("lost-ack replay: one revision, counters move once", async () => {
    const { lib, store } = makeLibrary();
    const g = await gen(lib);
    const b = await body(doc(), 0);
    val(await lib.put(SUB, uidOf(1), g, b));
    const after1 = await store.account(SUB);
    val(await lib.put(SUB, uidOf(1), g, b)); // replay
    const after2 = await store.account(SUB);
    expect(after2).toEqual(after1 ?? null);
    expect((await store.revisions(SUB, uidOf(1))).length).toBe(1);
    // replay of an update too
    const b2 = await body(doc("T2"), 1);
    val(await lib.put(SUB, uidOf(1), g, b2));
    const mid = await store.account(SUB);
    val(await lib.put(SUB, uidOf(1), g, b2));
    expect(await store.account(SUB)).toEqual(mid ?? null);
    expect(mid?.seq).toBe(2);
    expect(mid?.commits_today).toBe(2);
  });

  test("stale base is 409 CONFLICT with head and recent; state unchanged", async () => {
    const { lib, store } = makeLibrary();
    const g = await gen(lib);
    val(await lib.put(SUB, uidOf(1), g, await body(doc(), 0)));
    val(await lib.put(SUB, uidOf(1), g, await body(doc("B"), 1)));
    const before = await store.account(SUB);
    const r = await lib.put(SUB, uidOf(1), g, await body(doc("C"), 1));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("CONFLICT");
      expect(r.head?.rev).toBe(2);
      expect(r.recent?.length).toBe(2);
    }
    expect(await store.account(SUB)).toEqual(before ?? null);
  });

  test("a quiz with a video is refused: online copies carry images only", async () => {
    const { lib } = makeLibrary();
    const g = await gen(lib);
    const withClip = doc("Clip", `[[video:${"a".repeat(24)}.webm]]`);
    expect((await lib.put(SUB, uidOf(1), g, await body(withClip, 0))).ok).toBe(false);
  });

  test("hash mismatch, invalid doc, size", async () => {
    const { lib } = makeLibrary();
    const g = await gen(lib);
    const bad = JSON.stringify({ baseRev: 0, hash: "a".repeat(64), doc: doc() });
    expect((await lib.put(SUB, uidOf(1), g, bad)).ok).toBe(false);
    const r = await lib.put(
      SUB,
      uidOf(1),
      g,
      JSON.stringify({ baseRev: 0, hash: "a".repeat(64), doc: { nope: 1 } }),
    );
    expect(!r.ok && r.code).toBe("QUIZ_INVALID");
    const huge = await lib.put(SUB, uidOf(1), g, "x".repeat(600_000));
    expect(!huge.ok && huge.code).toBe("TOO_LARGE");
  });

  test("only the newest 10 revisions are kept and doc_bytes follows", async () => {
    const { lib, store } = makeLibrary();
    const g = await gen(lib);
    for (let i = 0; i < 13; i += 1)
      val(await lib.put(SUB, uidOf(1), g, await body(doc("T", `q${i}`), i)));
    const revs = await store.revisions(SUB, uidOf(1));
    expect(revs.map((r) => r.rev)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    const a = await store.account(SUB);
    expect(a?.doc_bytes).toBe(revs.reduce((n, r) => n + r.bytes, 0));
  });
});

describe("delete and restore (C07)", () => {
  test("delete removes revisions and refs; restore on a tombstone is NOT_FOUND; edit vs tombstone conflicts", async () => {
    const { lib, store, db } = makeLibrary();
    const g = await gen(lib);
    val(await lib.put(SUB, uidOf(1), g, await body(doc(), 0)));
    val(await lib.put(SUB, uidOf(1), g, await body(doc("B"), 1)));
    const del = val(await lib.remove(SUB, uidOf(1), 2, g));
    expect(del.head.deleted).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM revisions").get()).toEqual({ n: 0 });
    const a = await store.account(SUB);
    expect(a?.doc_bytes).toBe(0);
    expect(a?.quiz_count).toBe(0);
    // replay of the delete changes nothing
    val(await lib.remove(SUB, uidOf(1), 2, g));
    expect(await store.account(SUB)).toEqual(a ?? null);
    const restore = await lib.restore(SUB, uidOf(1), g, { rev: 1, baseRev: 3 });
    expect(!restore.ok && restore.code).toBe("NOT_FOUND");
    const edit = await lib.put(SUB, uidOf(1), g, await body(doc("C"), 2));
    expect(!edit.ok && edit.code).toBe("CONFLICT");
    // delete vs a remote edit: stale base is CONFLICT with a live head
    val(await lib.put(SUB, uidOf(2), g, await body(doc(), 0)));
    val(await lib.put(SUB, uidOf(2), g, await body(doc("E"), 1)));
    const lost = await lib.remove(SUB, uidOf(2), 1, g);
    expect(!lost.ok && lost.code === "CONFLICT" && lost.head?.deleted === false).toBe(true);
    expect((await lib.remove(SUB, uidOf(9), 1, g)).ok).toBe(false);
  });

  test("restore is a forward commit of an old doc", async () => {
    const { lib } = makeLibrary();
    const g = await gen(lib);
    const first = await body(doc("One"), 0);
    val(await lib.put(SUB, uidOf(1), g, first));
    val(await lib.put(SUB, uidOf(1), g, await body(doc("Two"), 1)));
    const r = val(await lib.restore(SUB, uidOf(1), g, { rev: 1, baseRev: 2 }));
    expect(r.head.rev).toBe(3);
    expect(r.head.hash).toBe(await contentHash(doc("One")));
  });
});

describe("changes, tombstone floor, reset (C08, C36)", () => {
  test("pages 200 heads; fresh scan has no reset loop; floor triggers a reset", async () => {
    const { lib, db, clock, store } = makeLibrary();
    const g = await gen(lib);
    for (let i = 1; i <= 205; i += 1) {
      if (i % 100 === 0) db.exec("UPDATE accounts SET quiz_count = 0"); // the 200-quiz quota is C12's job
      val(await lib.put(SUB, uidOf(i), g, await body(doc(`Q${i}`), 0)));
    }
    val(await lib.remove(SUB, uidOf(1), 1, g));
    const first = val(await lib.changes(SUB, { since: 0, full: false, after: "", gen: g }));
    expect(first.items.length).toBe(200);
    expect(first.more).toBe(true);
    const full1 = val(await lib.changes(SUB, { since: null, full: true, after: "", gen: g }));
    expect(full1.items.length).toBe(200);
    const full2 = val(
      await lib.changes(SUB, {
        since: null,
        full: true,
        after: full1.items[199]?.uid ?? "",
        gen: g,
      }),
    );
    expect(full1.items.length + full2.items.length).toBe(204); // tombstone excluded
    expect(full2.more).toBe(false);
    // prune the tombstone: floor rises, a stale cursor resets
    clock.now += 91 * 86_400_000;
    await store.pruneTombstones(clock.now);
    const a = await store.account(SUB);
    expect(a?.tomb_floor_seq).toBeGreaterThan(0);
    const stale = val(await lib.changes(SUB, { since: 1, full: false, after: "", gen: g }));
    expect(stale.reset).toBe(true);
    expect(
      db.query("SELECT COUNT(*) AS n FROM quizzes WHERE deleted_at IS NOT NULL").get(),
    ).toEqual({ n: 0 });
  });

  test("the tombstone prune touches only accounts that have a prunable tombstone (I-7)", async () => {
    const { lib, db, store, clock } = makeLibrary();
    const g = await gen(lib);
    await lib.put(SUB, uidOf(1), g, await body(doc(), 0));
    db.exec("CREATE TABLE upd (n INTEGER)");
    db.exec("CREATE TRIGGER t AFTER UPDATE ON accounts BEGIN INSERT INTO upd VALUES (1); END");
    clock.now += 91 * 86_400_000;
    await store.pruneTombstones(clock.now);
    expect(db.query("SELECT COUNT(*) AS n FROM upd").get()).toEqual({ n: 0 });
  });

  test("a rewound store: push after restore is GEN_MISMATCH or a rotated-gen reset, never a reused rev (C36)", async () => {
    const { lib, db, store } = makeLibrary();
    const g = await gen(lib);
    val(await lib.put(SUB, uidOf(1), g, await body(doc(), 0)));
    const snapshot = db.serialize();
    val(await lib.put(SUB, uidOf(1), g, await body(doc("B"), 1)));
    val(await lib.put(SUB, uidOf(1), g, await body(doc("C"), 2)));
    const cursor = (await store.account(SUB))?.seq ?? 0;
    // roll back the store
    db.exec(
      "DELETE FROM revisions; DELETE FROM quizzes; DELETE FROM accounts; DELETE FROM media_refs;",
    );
    const restored = (await import("bun:sqlite")).Database.deserialize(snapshot);
    for (const t of ["accounts", "quizzes", "revisions", "media_refs"]) {
      for (const row of restored.query(`SELECT * FROM ${t}`).all() as Record<string, unknown>[]) {
        const cols = Object.keys(row);
        db.query(
          `INSERT INTO ${t} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
        ).run(...(Object.values(row) as (string | number | null)[]));
      }
    }
    // runbook step: new gen per account
    await store.rotateGen(SUB, "f".repeat(32));
    const push = await lib.put(SUB, uidOf(1), g, await body(doc("D"), 2));
    expect(!push.ok && push.code).toBe("GEN_MISMATCH");
    // backstop: the gen step was missed, a cursor from the future rotates gen itself
    await store.rotateGen(SUB, g);
    const pull = val(await lib.changes(SUB, { since: cursor, full: false, after: "", gen: g }));
    expect(pull.reset).toBe(true);
    expect(pull.gen).not.toBe(g);
    const after = await lib.put(SUB, uidOf(1), g, await body(doc("E"), 1));
    expect(!after.ok && after.code).toBe("GEN_MISMATCH");
  });
});

describe("tenant isolation, quotas, read-only, erased (C10, C12, C16)", () => {
  test("another account sees nothing of alice's uid", async () => {
    const { lib } = makeLibrary();
    const g = await gen(lib);
    val(await lib.put(SUB, uidOf(1), g, await body(doc(), 0)));
    const gb = await gen(lib, "acct_bob");
    expect((await lib.getQuiz("acct_bob", uidOf(1), null)).ok).toBe(false);
    expect((await lib.revisions("acct_bob", uidOf(1))).ok).toBe(false);
    const r = await lib.remove("acct_bob", uidOf(1), 1, gb);
    expect(!r.ok && r.code).toBe("NOT_FOUND");
    const page = val(await lib.changes("acct_bob", { since: 0, full: false, after: "", gen: gb }));
    expect(page.items).toEqual([]);
  });

  test("quiz count and daily commit quotas", async () => {
    const { lib, db } = makeLibrary();
    const g = await gen(lib);
    db.exec(`UPDATE accounts SET quiz_count = 200 WHERE sub = '${SUB}'`);
    const r = await lib.put(SUB, uidOf(1), g, await body(doc(), 0));
    expect(!r.ok && r.code).toBe("QUOTA");
    db.exec(`UPDATE accounts SET quiz_count = 0`);
    val(await lib.put(SUB, uidOf(1), g, await body(doc(), 0)));
    db.exec(`UPDATE accounts SET commits_today = 1000`);
    const r2 = await lib.put(SUB, uidOf(1), g, await body(doc("B"), 1));
    expect(!r2.ok && r2.code).toBe("QUOTA");
  });

  test("read-only gates mutations and /changes writes nothing", async () => {
    const { lib, db } = makeLibrary({ readOnly: true });
    expect((await lib.gate(SUB, true))?.code).toBe("READ_ONLY");
    expect(await lib.gate(SUB, false)).toBeNull();
    // An empty answer would read as a wiped account (R6): reads the client trusts are refused too.
    const r = await lib.changes(SUB, { since: null, full: false, after: "", gen: "" });
    expect(r.ok ? "ok" : r.code).toBe("READ_ONLY");
    const f = await lib.changes(SUB, { since: null, full: true, after: "", gen: "" });
    expect(f.ok ? "ok" : f.code).toBe("READ_ONLY");
    expect(db.query("SELECT COUNT(*) AS n FROM accounts").get()).toEqual({ n: 0 });
  });

  test("erased subject is 410 and cannot commit", async () => {
    const { lib, db } = makeLibrary();
    const g = await gen(lib);
    db.exec(`INSERT INTO erased_subjects VALUES ('${SUB}', 1)`);
    expect((await lib.gate(SUB, false))?.code).toBe("ACCOUNT_GONE");
    const r = await lib.put(SUB, uidOf(1), g, await body(doc(), 0));
    expect(!r.ok && r.code).toBe("ACCOUNT_GONE");
  });

  test("an open wipe job blocks mutations with RETRY_LATER", async () => {
    const { lib, db } = makeLibrary();
    const g = await gen(lib);
    db.exec(
      `INSERT INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at) VALUES ('j', 'wipe', '${SUB}', 'a', NULL, 1, 1)`,
    );
    const r = await lib.put(SUB, uidOf(1), g, await body(doc(), 0));
    expect(!r.ok && r.code).toBe("RETRY_LATER");
  });
});

const lookDoc = (background?: string) => ({
  ...doc(),
  schema: 3,
  appearance: {
    themeMode: "dark",
    backgroundColor: "#101828",
    ...(background && { background }),
  },
  ...(background && { requires: ["appearance-media"] }),
});

describe("quiz look", () => {
  test("a colours-only look is stored as sent", async () => {
    const { lib } = makeLibrary({ blob: null });
    const g = await gen(lib);
    val(await lib.put(SUB, uidOf(1), g, await body(lookDoc(), 0)));
    expect(val(await lib.getQuiz(SUB, uidOf(1), null)).doc).toEqual(lookDoc());
  });

  test("the text-only library refuses a background", async () => {
    const { lib } = makeLibrary({ blob: null });
    const g = await gen(lib);
    for (const file of [`[[img:${"a".repeat(24)}.webp]]`, `[[video:${"a".repeat(24)}.webm]]`]) {
      expect((await lib.put(SUB, uidOf(1), g, await body(lookDoc(file), 0))).ok).toBe(false);
    }
  });
});
