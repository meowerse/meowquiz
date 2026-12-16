import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { hmacErasure } from "../erasure";
import { d1FromBun } from "../test-d1";
import { PublicLibrary } from "./core";
import { putLedger, readLedger, readLedgerSince } from "./ledger";
import { reconcilePublic, wipeStatements } from "./lifecycle";
import { ALICE, BOB, MOD, input, makePub, quizDoc } from "./test-public";
import { publicCron, publicSweep } from "./sweep";

const count = (t: ReturnType<typeof makePub>, table: string): number =>
  (t.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const erase = (t: ReturnType<typeof makePub>, sub: string) => t.erase(sub);

describe("publisher erasure (PB15)", () => {
  test("after Phase A every pid answers 404; the sweep leaves zero rows, zero R2 keys, counters at 0; copies stay", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const b = await t.publish(ALICE, quizDoc("Bravo", "b"), { visibility: "unlisted" });
    await t.pub.open(a.pid, "copy", "khBob");
    expect(t.state("pub_doc_bytes")).toBeGreaterThan(0);
    t.db.exec(`UPDATE pub_listings SET has_media = 1 WHERE pid = '${a.pid}'`);
    await t.blob.put(`pub/${a.pid}/1/m/x`, new Uint8Array([1]), await sha(new Uint8Array([1])));
    const copyBefore = count(t, "revisions");
    await erase(t, ALICE);
    for (const p of [a.pid, b.pid]) {
      expect(await t.pub.previewOf(p)).toMatchObject({ ok: false, code: "NOT_FOUND" });
      t.assertTerms(p);
    }
    expect(t.listing(a.pid)).toMatchObject({ state: "erased", publisher_sub: "", src_uid: "" });
    expect(count(t, "pub_publishers")).toBe(0);
    await publicSweep(t.pub);
    for (const table of [
      "pub_listings",
      "pub_versions",
      "pub_media",
      "pub_terms",
      "pub_reports",
      "pub_usage",
    ])
      expect(count(t, table)).toBe(0);
    expect(t.blob.objects.size).toBe(0);
    expect(t.state("pub_doc_bytes")).toBe(0);
    expect(count(t, "revisions")).toBe(copyBefore); // private data and others' copies are not this module's to touch
  });

  test("a purge racing a publish never leaves a live listing", async () => {
    const t = makePub();
    const src = await t.save(ALICE, quizDoc("Race", "r"));
    t.db.exec(`INSERT INTO erased_subjects (sub, erased_at) VALUES ('${ALICE}', 1)`);
    const r = await t.pub.publish(ALICE, (await import("./test-public")).input(src));
    expect(r).toMatchObject({ ok: false, code: "ACCOUNT_GONE" });
    expect(count(t, "pub_listings")).toBe(0);
    expect(count(t, "pub_publishers")).toBe(0);
    expect(t.state("pub_doc_bytes")).toBe(0);
  });

  test("an open wipe job blocks publishing with RETRY_LATER", async () => {
    const t = makePub();
    const src = await t.save(ALICE, quizDoc("Wipe", "w"));
    t.db.exec(
      `INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('j', 'wipe', '${ALICE}', 'a', 1, 1)`,
    );
    expect(await t.pub.publish(ALICE, (await import("./test-public")).input(src))).toMatchObject({
      ok: false,
      code: "RETRY_LATER",
    });
  });

  test("collisions: two erased reporters on one pid; an erased publisher with two held rows", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    for (const r of ["r1", "r2", "r3"])
      await t.pub.report(r, a.pid, { category: "spam", ver: 1, detail: "" });
    expect(t.listing(a.pid)).toMatchObject({ open_reports: 3, report_weight: 15 });
    await erase(t, "r1");
    await erase(t, "r2");
    expect(t.listing(a.pid)).toMatchObject({ state: "live", open_reports: 1, report_weight: 5 });
    expect(count(t, "pub_reports")).toBe(1);
    const x = await t.publish(BOB, quizDoc("X", "x"));
    const y = await t.publish(BOB, quizDoc("Y", "y"));
    const admin = { sub: MOD, role: "admin" as const };
    for (const p of [x.pid, y.pid]) {
      await t.pub.act(admin, p, { action: "takedown", reason: "csam" });
      await t.pub.act(admin, p, { action: "hold", reason: "csam" });
    }
    await erase(t, BOB);
    for (const p of [x.pid, y.pid])
      expect(t.listing(p)).toMatchObject({
        state: "removed",
        hold: 1,
        publisher_sub: "",
        src_uid: "",
      });
    await publicSweep(t.pub);
    expect(count(t, "pub_listings WHERE hold = 1")).toBe(2); // held evidence survives the sweep
    expect(await t.pub.previewOf(x.pid)).toMatchObject({ ok: false, code: "PUBLICATION_GONE" });
  });

  test("the cron reconciles open wipe jobs without the receiver", async () => {
    const t = makePub();
    const b = await t.publish(BOB, quizDoc("Bravo", "b"));
    t.db.exec(
      `INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('j', 'wipe', '${BOB}', 'a', 1, 1)`,
    );
    await reconcilePublic(t.pub);
    expect(t.listing(b.pid)?.state).toBe("unpublished");
    t.assertTerms(b.pid);
    await reconcilePublic(t.pub); // idempotent
    expect(t.listing(b.pid)?.state).toBe("unpublished");
  });

  test("wipe unpublishes everything, deletes terms and keeps strikes (PB03)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const b = await t.publish(ALICE, quizDoc("Bravo", "b"));
    await t.pub.report("r1", b.pid, { category: "spam", ver: 1, detail: "" });
    t.db.exec(`UPDATE pub_publishers SET strikes = 2 WHERE sub = '${ALICE}'`);
    await t.d1.batch(wipeStatements(t.d1, ALICE, t.clock.now));
    expect(t.listing(a.pid)).toMatchObject({ state: "unpublished", purge_after: t.clock.now });
    expect(t.listing(b.pid)?.purge_after).toBe(t.clock.now + 30 * 86_400_000); // open report: kept for review
    t.assertTerms(a.pid);
    expect(
      t.db.query("SELECT strikes, live_count FROM pub_publishers WHERE sub = ?").get(ALICE),
    ).toEqual({ strikes: 2, live_count: 0 });
  });
});

describe("sweep order (PB11 PB15)", () => {
  test("R2 is deleted before any D1 row of the listing", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    t.db.exec(`UPDATE pub_listings SET has_media = 1 WHERE pid = '${a.pid}'`);
    await t.blob.put(`pub/${a.pid}/1/m/x`, new Uint8Array([1]), await sha(new Uint8Array([1])));
    await t.pub.unpublish(ALICE, a.pid);
    const seen: number[] = [];
    const realDelete = t.blob.delete.bind(t.blob);
    t.blob.delete = async (keys) => {
      seen.push(count(t, "pub_versions"));
      return realDelete(keys);
    };
    await publicSweep(t.pub);
    expect(seen).toEqual([1]);
    expect(count(t, "pub_versions")).toBe(0);
  });

  test("a retired version is swept and its bytes leave both counters", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("Orig", "one"));
    const uid = t.listing(item.pid)?.src_uid as string;
    const { contentHash } = await import("../../src/core/content-hash");
    const g = await t.lib.changes(ALICE, { since: null, full: false, after: "", gen: "" });
    if (!g.ok) throw new Error();
    const d2 = quizDoc("Orig", "two");
    const r = await t.lib.put(
      ALICE,
      uid,
      g.value.gen,
      JSON.stringify({ baseRev: 1, hash: await contentHash(d2), doc: d2 }),
    );
    if (!r.ok) throw new Error();
    await t.pub.newVersion(ALICE, item.pid, { rev: r.value.head.rev, hash: await contentHash(d2) });
    const both = t.state("pub_doc_bytes");
    await publicSweep(t.pub);
    expect(count(t, "pub_versions")).toBe(1);
    expect(t.state("pub_doc_bytes")).toBeLessThan(both);
    expect(t.db.query("SELECT doc_bytes FROM pub_publishers").get()).toEqual({
      doc_bytes: t.state("pub_doc_bytes"),
    });
    await publicSweep(t.pub); // replay subtracts 0
    expect(t.state("pub_doc_bytes")).toBe(
      (t.db.query("SELECT doc_bytes FROM pub_publishers").get() as { doc_bytes: number }).doc_bytes,
    );
  });
});

describe("restore and ledger (PB16)", () => {
  test("snapshot, unpublish and takedown, restore the snapshot, replay the ledger: nothing resurrected", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const b = await t.publish(ALICE, quizDoc("Bravo", "b"));
    const snapshot = t.db.serialize();
    t.clock.now += 60_000;
    await t.pub.unpublish(ALICE, a.pid);
    await t.pub.act({ sub: MOD, role: "admin" }, b.pid, { action: "takedown", reason: "illegal" });
    // D1 Time Travel restore: the database goes back, R2 does not.
    const restoredDb = Database.deserialize(snapshot);
    const restored = new PublicLibrary({ ...t.pub.d, d1: d1FromBun(restoredDb) });
    expect(
      (
        restoredDb.query("SELECT state FROM pub_listings WHERE pid = ?").get(a.pid) as {
          state: string;
        }
      ).state,
    ).toBe("live");
    for (const e of await readLedgerSince(t.blob, t.clock.now - 3_600_000, t.clock.now))
      await restored.applyLedger(e);
    const state = (pid: string) =>
      (
        restoredDb.query("SELECT state FROM pub_listings WHERE pid = ?").get(pid) as {
          state: string;
        }
      ).state;
    expect(state(a.pid)).toBe("unpublished");
    expect(state(b.pid)).toBe("removed");
    expect((restoredDb.query("SELECT COUNT(*) AS n FROM pub_terms").get() as { n: number }).n).toBe(
      0,
    );
    expect(await restored.previewOf(b.pid)).toMatchObject({ ok: false, code: "PUBLICATION_GONE" });
  });

  test("takedown at t1 then reinstate at t2, then a cron replay: the listing stays live", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const admin = { sub: MOD, role: "admin" as const };
    t.clock.now += 1000;
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "other" });
    t.clock.now += 1000;
    await t.pub.act(admin, a.pid, { action: "reinstate", reason: "other" });
    await publicCron(t.pub);
    expect(t.listing(a.pid)?.state).toBe("live");
    t.assertTerms(a.pid);
    expect((await readLedger(t.blob, t.clock.now)).map((e) => e.action)).toEqual([
      "takedown",
      "reinstate",
    ]);
  });

  test("a ledger put that succeeded while the D1 batch failed is applied by the next cron", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    t.clock.now += 1000;
    await putLedger(
      t.blob,
      {
        action: "takedown",
        at: t.clock.now,
        to: "removed",
        pids: [a.pid],
        from: ["live"],
        base: { [a.pid]: t.listing(a.pid)?.updated_at as number },
        pa: t.clock.now + 5,
      },
      "deadbeef",
    );
    expect(t.listing(a.pid)?.state).toBe("live");
    await publicCron(t.pub);
    expect(t.listing(a.pid)).toMatchObject({ state: "removed", updated_at: t.clock.now });
    t.assertTerms(a.pid);
  });

  test("a failed ledger put refuses the transition and changes nothing; a lost CAS removes its entry", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const realPut = t.blob.put.bind(t.blob);
    t.blob.put = async () => {
      throw new Error("r2 down");
    };
    expect(await t.pub.unpublish(ALICE, a.pid)).toMatchObject({ ok: false, code: "RETRY_LATER" });
    expect(t.listing(a.pid)?.state).toBe("live");
    t.blob.put = realPut;
    // lost CAS: the row changes between the read and the batch
    const real = t.pub.d.d1.batch.bind(t.pub.d.d1);
    t.pub.d.d1.batch = async (s) => {
      t.db.exec(`UPDATE pub_listings SET updated_at = updated_at + 5 WHERE pid = '${a.pid}'`);
      return real(s);
    };
    await t.pub.unpublish(ALICE, a.pid);
    t.pub.d.d1.batch = real;
    expect(t.listing(a.pid)?.state).toBe("live");
    expect((await readLedger(t.blob, t.clock.now)).length).toBe(0);
  });
});

async function sha(bytes: Uint8Array): Promise<string> {
  return [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("publisher erasure under the keyed (HMAC) record", () => {
  const PEPPER = `v1:${Buffer.alloc(32, 7).toString("base64url")}`;
  const keyed = () => {
    const erasure = hmacErasure(PEPPER);
    if (!erasure) throw new Error("pepper");
    return makePub({ erasure });
  };

  test("the record is v1:HMAC, listings stop being public, and every guard stays closed", async () => {
    const t = keyed();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const src = await t.save(ALICE, quizDoc("Again", "z"));
    await t.erase(ALICE);
    const rows = t.db.query("SELECT sub FROM erased_subjects").all() as { sub: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sub).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(rows[0]?.sub).not.toContain(ALICE);
    expect((await t.pub.discover({ cursor: null, limit: 10 })).items).toEqual([]);
    expect(await t.pub.previewOf(a.pid)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    // publish, patch, version and report are refused for the erased subject
    expect(await t.pub.publish(ALICE, input(src))).toMatchObject({
      ok: false,
      code: "ACCOUNT_GONE",
    });
    expect(count(t, "pub_publishers")).toBe(0);
    const b = await t.publish(BOB, quizDoc("Bravo", "b"));
    expect(
      await t.pub.report(ALICE, b.pid, { category: "spam", ver: 1, detail: "" }),
    ).toMatchObject({ ok: false });
    expect(count(t, "pub_reports")).toBe(0);
  });

  test("only the keyed record exists (no cascade yet): a listing is still not served and a pid is 404", async () => {
    const t = keyed();
    const a = await t.publish(ALICE, quizDoc("Alpha", "a"));
    const src = await t.save(ALICE, quizDoc("B", "b"));
    t.db.exec(
      `INSERT INTO erased_subjects (sub, erased_at) VALUES ('${await t.erasure.record(ALICE)}', 1)`,
    );
    expect(await t.pub.previewOf(a.pid)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await t.pub.publish(ALICE, input(src))).toMatchObject({
      ok: false,
      code: "ACCOUNT_GONE",
    });
  });

  test("a raw-sub row is NOT an erasure record under the keyed store (the old comparison would have matched)", async () => {
    const t = keyed();
    await t.publish(ALICE, quizDoc("Alpha", "a"));
    t.db.exec(`INSERT INTO erased_subjects (sub, erased_at) VALUES ('${ALICE}', 1)`);
    expect(await t.pub.publish(ALICE, input(await t.save(ALICE, quizDoc("B", "b"))))).toMatchObject(
      {
        ok: true,
      },
    );
  });
});

test("a text-only sweep keeps media rows without charging the cron budget", async () => {
  const t = makePub({ blob: null });
  t.db.exec(
    `INSERT INTO pub_listings (pid, publisher_sub, src_uid, state, visibility, title, category, language, has_media, purge_after, created_at, updated_at)
     VALUES ('pm', 'p', 'q', 'erased', 'public', 'T', 'general', 'en', 1, 1, 1, 1)`,
  );
  const takes: number[] = [];
  const done = await publicSweep(t.pub, 20, (n) => {
    takes.push(n);
    return true;
  });
  expect(done).toBe(0);
  expect(takes).toEqual([3, 1]);
  expect(t.db.query("SELECT state FROM pub_listings WHERE pid = 'pm'").get()).toEqual({
    state: "erased",
  });
});
