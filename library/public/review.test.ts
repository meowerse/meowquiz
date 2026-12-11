import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { d1FromBun } from "../test-d1";
import { PublicLibrary } from "./core";
import { putLedger, readLedgerSince } from "./ledger";
import { reconcilePublic } from "./lifecycle";
import { ipKey, limited, resetIsolateState } from "./routes";
import { publicCron, publicSweep } from "./sweep";
import { ALICE, BOB, MOD, makePub, quizDoc } from "./test-public";

const admin = { sub: MOD, role: "admin" as const };
const rep = (
  t: ReturnType<typeof makePub>,
  sub: string,
  pid: string,
  category: "sexual_minors" | "spam" | "illegal" = "spam",
) => t.pub.report(sub, pid, { category, ver: 1, detail: "" });
const n = (t: ReturnType<typeof makePub>, sql: string): number =>
  (t.db.query(`SELECT COUNT(*) AS n FROM ${sql}`).get() as { n: number }).n;

describe("review fixes: moderation reach (I1 I2 M6)", () => {
  test("removed, quarantined and review items carry the contact addresses (I1)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    expect((await t.pub.mine(ALICE))[0]).not.toHaveProperty("contact");
    await t.pub.act(admin, a.pid, { action: "quarantine", reason: "other" });
    expect((await t.pub.mine(ALICE))[0]).toMatchObject({
      state: "quarantined",
      contact: { content: "contact@alxnko.dev", privacy: "privacy@alxnko.dev" },
    });
  });

  test("a publisher cannot escape moderation by unpublishing: queue, takedown, hold (I2)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    const clean = await t.publish(ALICE, quizDoc("B", "b"));
    t.age("r1");
    await rep(t, "r1", a.pid, "illegal");
    await t.pub.unpublish(ALICE, a.pid);
    await t.pub.unpublish(ALICE, clean.pid);
    expect(t.listing(a.pid)).toMatchObject({ state: "unpublished" });
    expect(Number(t.listing(a.pid)?.purge_after)).toBeGreaterThan(t.clock.now); // kept 30 d for review
    const q = (await t.pub.queue()).items.map((i) => i.pid);
    expect(q).toContain(a.pid);
    expect(q).not.toContain(clean.pid);
    expect(await t.pub.act(admin, a.pid, { action: "takedown", reason: "illegal" })).toMatchObject({
      ok: true,
      value: { state: "removed" },
    });
    expect(await t.pub.act(admin, a.pid, { action: "hold", reason: "csam" })).toMatchObject({
      ok: true,
    });
    t.clock.now += 40 * 86_400_000;
    await publicSweep(t.pub);
    expect(t.listing(a.pid)).toMatchObject({ state: "removed", hold: 1 }); // held evidence survives
  });

  test("a publisher may appeal a review listing; a ban also quarantines review rows (M6)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    const b = await t.publish(ALICE, quizDoc("B", "b"));
    t.age("r1", "r2");
    await rep(t, "r1", a.pid, "sexual_minors"); // aged reporter: weight 100
    expect(t.listing(a.pid)?.state).toBe("review");
    expect(await t.pub.appeal(ALICE, a.pid, "this is a mistake")).toMatchObject({ ok: true });
    await t.pub.act(admin, b.pid, { action: "ban_publisher", reason: "spam" });
    expect(t.listing(a.pid)?.state).toBe("quarantined");
    expect(t.listing(b.pid)?.state).toBe("quarantined");
  });
});

describe("review fixes: ledger replay safety (I3 M5)", () => {
  test("a lost-CAS leftover entry, with a failing delete, never moves a row that moved on (I3)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "other" });
    t.clock.now += 1000;
    // Moderator A reinstates; the row changes under it (another actor), so the batch loses its CAS.
    const real = t.pub.d.d1.batch.bind(t.pub.d.d1);
    t.pub.d.d1.batch = async (s) => {
      t.db.exec(`UPDATE pub_listings SET updated_at = updated_at + 1 WHERE pid = '${a.pid}'`);
      return real(s);
    };
    const realDelete = t.blob.delete.bind(t.blob);
    t.blob.delete = async () => {
      throw new Error("r2 delete failed"); // the compensating delete fails: the entry stays behind
    };
    expect(await t.pub.act(admin, a.pid, { action: "reinstate", reason: "other" })).toMatchObject({
      ok: false,
    });
    t.pub.d.d1.batch = real;
    t.blob.delete = realDelete;
    t.clock.now += 1000;
    await publicCron(t.pub);
    expect(t.listing(a.pid)?.state).toBe("removed"); // not resurrected
    t.assertTerms(a.pid);
  });

  test("an entry is applied only from the state it was written for (I3)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.act(admin, a.pid, { action: "quarantine", reason: "other" });
    t.clock.now += 1000;
    await putLedger(
      t.blob,
      {
        action: "takedown",
        at: t.clock.now,
        to: "removed",
        pids: [a.pid],
        from: ["live"],
        base: { [a.pid]: 0 },
      },
      "cafe0001",
    );
    await publicCron(t.pub);
    expect(t.listing(a.pid)?.state).toBe("quarantined");
  });

  test("a ban survives a restore: replay re-bans and re-quarantines (M5)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    const snapshot = t.db.serialize();
    t.clock.now += 60_000;
    await t.pub.act(admin, a.pid, { action: "ban_publisher", reason: "spam" });
    const db = Database.deserialize(snapshot);
    const restored = new PublicLibrary({ ...t.pub.d, d1: d1FromBun(db) });
    expect(db.query("SELECT banned_until FROM pub_publishers").get()).toEqual({
      banned_until: null,
    });
    for (const e of await readLedgerSince(t.blob, t.clock.now - 3_600_000, t.clock.now))
      await restored.applyLedger(e);
    expect(
      (db.query("SELECT banned_until FROM pub_publishers").get() as { banned_until: number })
        .banned_until,
    ).toBeGreaterThan(0);
    expect(db.query("SELECT state FROM pub_listings").get()).toEqual({ state: "quarantined" });
    // A later unban is also replayed and wins over the ban.
    t.clock.now += 1000;
    await t.pub.act(admin, a.pid, { action: "unban_publisher", reason: "spam" });
    for (const e of await readLedgerSince(t.blob, t.clock.now - 3_600_000, t.clock.now))
      await restored.applyLedger(e);
    expect(db.query("SELECT banned_until FROM pub_publishers").get()).toEqual({
      banned_until: null,
    });
  });
});

describe("review fixes: anonymous open and limits (I4 M2)", () => {
  test("LIBRARY_READONLY: an anonymous open serves the document and writes nothing (M2)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    const ro = new PublicLibrary({ ...t.pub.d, readOnly: true });
    expect(await ro.open(a.pid, "play", "khA")).toMatchObject({ ok: true });
    expect(n(t, "pub_usage")).toBe(0);
    expect(t.listing(a.pid)?.plays).toBe(0);
    expect(t.state("pub_opens_day")).toBe(0);
  });

  test("IPv6 callers are keyed by their /64; IPv4 as is (I4)", () => {
    expect(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(ipKey("2001:DB8:1:2::1"));
    expect(ipKey("2001:db8:1:2::1")).not.toBe(ipKey("2001:db8:1:3::1"));
    expect(ipKey("::1")).toBe("v6:0:0:0:0");
    expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
    expect(ipKey(undefined)).toBe("unknown");
  });

  test("the limiter evicts the oldest entry on overflow instead of resetting everyone (I4)", () => {
    resetIsolateState();
    const now = 1_800_000_000_000;
    for (let i = 0; i < 4990; i++) limited(`filler${i}`, now);
    for (let i = 0; i < 121; i++) limited("abuser", now);
    expect(limited("abuser", now)).toBe(true);
    for (let i = 0; i < 50; i++) limited(`late${i}`, now); // overflow: oldest fillers go, not the abuser
    expect(limited("abuser", now)).toBe(true);
    resetIsolateState();
  });
});

describe("review fixes: sweep and erasure (I5 I6 M3 M4)", () => {
  test("a text-only listing never touches R2: no list, no delete, no empty delete (I5)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.unpublish(ALICE, a.pid);
    const calls: string[] = [];
    const { list, delete: del } = t.blob;
    t.blob.list = async (p, l) => (calls.push(`list ${p}`), list.call(t.blob, p, l));
    t.blob.delete = async (k) => (calls.push(`delete ${k.length}`), del.call(t.blob, k));
    await publicSweep(t.pub);
    expect(calls.filter((c) => c.startsWith("delete 0"))).toEqual([]);
    expect(calls.filter((c) => c.includes("pub/"))).toEqual([]);
    expect(t.listing(a.pid)?.state).toBe("gone");
  });

  test("a media listing with no objects left does not call delete([]) (I5)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    t.db.exec(`UPDATE pub_listings SET has_media = 1 WHERE pid = '${a.pid}'`);
    await t.pub.unpublish(ALICE, a.pid);
    let empty = 0;
    const del = t.blob.delete.bind(t.blob);
    t.blob.delete = async (k) => {
      if (k.length === 0) empty++;
      return del(k);
    };
    await publicSweep(t.pub);
    expect(empty).toBe(0);
  });

  test("a new erasure is applied by the next run even after many old ones (I6)", async () => {
    const t = makePub();
    for (let i = 1; i <= 30; i++)
      t.db.exec(`INSERT INTO erased_subjects (sub, erased_at) VALUES ('old${i}', ${i})`);
    await reconcilePublic(t.pub); // 20
    await reconcilePublic(t.pub); // 10 (backlog drained)
    const a = await t.publish(BOB, quizDoc("B", "b"));
    t.db.exec(`INSERT INTO erased_subjects (sub, erased_at) VALUES ('${BOB}', 5000)`);
    await reconcilePublic(t.pub);
    expect(t.listing(a.pid)?.state).toBe("erased");
    expect(t.db.query("SELECT v FROM state WHERE k = 'pub_erase_mark'").get()).toEqual({
      v: `5000:${BOB}`,
    });
  });

  test("allowlist `sub:` keyed usage rows are erased too (M4)", async () => {
    const t = makePub();
    const a = await t.publish(BOB, quizDoc("A", "a"));
    await t.pub.open(a.pid, "play", await t.khOf(`sub:${ALICE}`));
    await t.pub.open(a.pid, "play", await t.khOf(`ip:1.2.3.4`));
    t.db.exec(`INSERT INTO erased_subjects (sub, erased_at) VALUES ('${ALICE}', 1)`);
    await reconcilePublic(t.pub);
    expect(n(t, "pub_usage")).toBe(1);
  });

  test("the cron moves any live row at the weight threshold to review even when the ledger is down (M3)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    t.db.exec(
      `UPDATE pub_listings SET report_weight = 100, open_reports = 1 WHERE pid = '${a.pid}'`,
    );
    t.blob.put = async () => {
      throw new Error("r2 down");
    };
    await publicCron(t.pub);
    expect(t.listing(a.pid)?.state).toBe("review");
    t.assertTerms(a.pid);
  });
});

describe("review fixes: single-report mitigations (owner decision)", () => {
  test("a young reporter weighs at most 25; an aged one reaches review and leaves an alert row", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await rep(t, "fresh", a.pid, "sexual_minors");
    expect(t.listing(a.pid)).toMatchObject({ state: "live", report_weight: 25, open_reports: 1 });
    t.age("old");
    await rep(t, "old", a.pid, "sexual_minors");
    expect(t.listing(a.pid)?.state).toBe("review");
    expect(n(t, "pub_mod_log WHERE action = 'auto_review'")).toBe(1);
    expect(t.state("pub_review_moved")).toBe(1);
  });

  test("one reporter moves at most 3 listings to review per day; later reports weigh 0", async () => {
    const t = makePub();
    t.age("old");
    for (let i = 0; i < 4; i++) {
      const p = await t.publish(ALICE, quizDoc(`Q${i}`, `m${i}`));
      await rep(t, "old", p.pid, "sexual_minors");
      expect(t.listing(p.pid)?.state, `listing ${i}`).toBe(i < 3 ? "review" : "live");
    }
    expect(t.state("pub_review_moved")).toBe(3);
    t.clock.now += 86_400_001;
    const again = await t.publish(ALICE, quizDoc("again", "again"));
    await rep(t, "old", again.pid, "sexual_minors");
    expect(t.listing(again.pid)?.state).toBe("review");
  });
});

describe("delta review fixes (N1 N2 N3 N5 m2 m4 m6 m7)", () => {
  test("reinstate goes back to the state before the takedown; withdrawn stays withdrawn (N1)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    t.age("r1");
    await rep(t, "r1", a.pid, "illegal");
    await t.pub.unpublish(ALICE, a.pid);
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "illegal" });
    expect(t.listing(a.pid)?.prev_state).toBe("unpublished");
    expect(await t.pub.act(admin, a.pid, { action: "reinstate", reason: "other" })).toMatchObject({
      ok: true,
      value: { state: "unpublished" },
    });
    expect(await t.pub.previewOf(a.pid)).toMatchObject({ ok: false, code: "PUBLICATION_GONE" });
    t.assertTerms(a.pid);
    expect(t.listing(a.pid)?.purge_after).toBe(t.clock.now); // reports were closed by the takedown: purge now
  });

  test("reinstate to live respects the live cap and re-indexes only live+public (N1)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "other" });
    t.db.exec(`UPDATE pub_publishers SET live_count = 50 WHERE sub = '${ALICE}'`);
    expect(await t.pub.act(admin, a.pid, { action: "reinstate", reason: "other" })).toMatchObject({
      ok: false,
    });
    expect(t.listing(a.pid)?.state).toBe("removed");
    t.db.exec(`UPDATE pub_publishers SET live_count = 0 WHERE sub = '${ALICE}'`);
    await t.pub.act(admin, a.pid, { action: "reinstate", reason: "other" });
    expect(t.listing(a.pid)?.state).toBe("live");
    t.assertTerms(a.pid);
    // an unlisted listing returns to live without terms
    const u = await t.publish(ALICE, quizDoc("U", "u"), { visibility: "unlisted" });
    await t.pub.act(admin, u.pid, { action: "takedown", reason: "other" });
    await t.pub.act(admin, u.pid, { action: "reinstate", reason: "other" });
    t.assertTerms(u.pid);
    expect(t.termRows(u.pid)).toBe(0);
  });

  test("a ban quarantines ALL live and review rows (50 live + 1 review) in several ledger entries (N2)", async () => {
    const t = makePub();
    const pids: string[] = [];
    for (let i = 0; i < 50; i++) {
      if (i % 20 === 0) t.clock.now += 86_400_000;
      pids.push((await t.publish(ALICE, quizDoc(`Q${i}`, `m${i}`))).pid);
    }
    await t.pub.moveToReview(pids[7] ?? "", "x");
    expect(t.listing(pids[7] ?? "")?.state).toBe("review");
    pids.push((await t.publish(ALICE, quizDoc("extra", "extra"))).pid); // 50 live + 1 review
    expect(n(t, "pub_listings WHERE state = 'live'")).toBe(50);
    await t.pub.act(admin, pids[0] ?? "", { action: "ban_publisher", reason: "spam" });
    expect(n(t, "pub_listings WHERE state IN ('live','review')")).toBe(0);
    expect(n(t, "pub_listings WHERE state = 'quarantined'")).toBe(51);
    expect(n(t, "pub_terms")).toBe(0);
    expect(t.db.query("SELECT live_count FROM pub_publishers").get()).toEqual({ live_count: 0 });
    const entries = await readLedgerSince(t.blob, t.clock.now - 3_600_000, t.clock.now);
    const bans = entries.filter((e) => e.action === "ban_publisher");
    expect(bans.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...bans.map((e) => e.pids.length))).toBeLessThanOrEqual(50);
    expect(new Set(bans.flatMap((e) => e.pids)).size).toBe(51);
  });

  test("rows of a banned publisher are not served even if still live (N2)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Banned elka", "a"));
    t.db.exec(`UPDATE pub_publishers SET banned_until = ${t.clock.now + 1_000_000}`);
    expect(await t.pub.previewOf(a.pid)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await t.pub.open(a.pid, "play", "k")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect((await t.pub.discover({ cursor: null, limit: 24 })).items).toEqual([]);
    expect((await t.pub.search({ q: "elka", cursor: null, limit: 24 })).items).toEqual([]);
  });

  test("the same source cannot be re-published past a takedown or a kept withdrawal (N3)", async () => {
    const t = makePub();
    const src = await t.save(ALICE, quizDoc("A", "a"));
    const first = await t.pub.publish(ALICE, t.input(src));
    if (!first.ok) throw new Error();
    await t.pub.act(admin, first.value.item.pid, { action: "takedown", reason: "other" });
    expect(await t.pub.publish(ALICE, t.input(src))).toMatchObject({ ok: false, code: "CONFLICT" });
    // withdrawn with an open report: kept for review, so still blocked
    const src2 = await t.save(ALICE, quizDoc("B", "b"));
    const second = await t.pub.publish(ALICE, t.input(src2));
    if (!second.ok) throw new Error();
    t.age("r1");
    await rep(t, "r1", second.value.item.pid, "illegal");
    await t.pub.unpublish(ALICE, second.value.item.pid);
    expect(await t.pub.publish(ALICE, t.input(src2))).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    // an ordinary withdrawal (purged at once) may be republished under a new pid
    const src3 = await t.save(ALICE, quizDoc("C", "c"));
    const third = await t.pub.publish(ALICE, t.input(src3));
    if (!third.ok) throw new Error();
    await t.pub.unpublish(ALICE, third.value.item.pid);
    t.clock.now += 1;
    expect(await t.pub.publish(ALICE, t.input(src3))).toMatchObject({ ok: true });
  });

  test("a takedown is replayed after a restore even when the auto-review ledger put had failed (N5)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    const snapshot = t.db.serialize(); // the row is live here
    t.clock.now += 1000;
    const put = t.blob.put.bind(t.blob);
    t.blob.put = async () => {
      throw new Error("r2 down");
    };
    await t.pub.moveToReview(a.pid, "x"); // hides without a ledger entry
    t.blob.put = put;
    expect(t.listing(a.pid)?.state).toBe("review");
    t.clock.now += 1000;
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "illegal" });
    const db = Database.deserialize(snapshot);
    const restored = new PublicLibrary({ ...t.pub.d, d1: d1FromBun(db) });
    for (const e of await readLedgerSince(t.blob, t.clock.now - 3_600_000, t.clock.now))
      await restored.applyLedger(e);
    expect(db.query("SELECT state FROM pub_listings").get()).toEqual({ state: "removed" });
  });

  test("dismiss on an unpublished listing closes the reports and ends the hold on content (m2)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    t.age("r1");
    await rep(t, "r1", a.pid, "illegal");
    await t.pub.unpublish(ALICE, a.pid);
    expect(await t.pub.act(admin, a.pid, { action: "dismiss", reason: "other" })).toMatchObject({
      ok: true,
      value: { state: "unpublished" },
    });
    expect(t.listing(a.pid)).toMatchObject({ open_reports: 0, purge_after: t.clock.now });
    expect((await t.pub.queue()).items.map((i) => i.pid)).not.toContain(a.pid);
  });

  test("erasure tombstones the reporter's alert rows (m4)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    t.age("old");
    await rep(t, "old", a.pid, "sexual_minors");
    expect(n(t, "pub_mod_log WHERE action = 'auto_review'")).toBe(1);
    t.db.exec(`INSERT INTO erased_subjects (sub, erased_at) VALUES ('old', 1)`);
    await reconcilePublic(t.pub);
    expect(n(t, "pub_mod_log WHERE actor_kh = 'erased'")).toBe(1);
    expect(
      t.db.query("SELECT actor_kh FROM pub_mod_log WHERE action = 'auto_review'").get(),
    ).toEqual({
      actor_kh: "erased",
    });
  });

  test("the per-reporter cap holds under parallel reports (m6)", async () => {
    const t = makePub();
    t.age("old");
    const ps = [];
    for (let i = 0; i < 5; i++) ps.push(await t.publish(ALICE, quizDoc(`Q${i}`, `m${i}`)));
    await Promise.all(ps.map((p) => rep(t, "old", p.pid, "sexual_minors")));
    expect(n(t, "pub_listings WHERE state = 'review'")).toBe(3);
  });

  test("an IPv4-mapped IPv6 address is the IPv4 key (m7)", () => {
    expect(ipKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(ipKey("::FFFF:cb00:7109")).toBe("203.0.113.9");
  });
});
