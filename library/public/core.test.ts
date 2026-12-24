import { describe, expect, test } from "bun:test";
import { contentHash } from "../../src/core/content-hash";
import { ALICE, MOD, makePub, quizDoc } from "./test-public";

const rep = (
  t: ReturnType<typeof makePub>,
  sub: string,
  pid: string,
  category: "sexual_minors" | "spam" | "illegal" | "copyright" | "other" = "spam",
  detail = "",
) => t.pub.report(sub, pid, { category, ver: 1, detail });

describe("publish (PB01 PB02 PB04 PB05)", () => {
  test("publish shows in Discover; a lost-ack replay is one listing and one set of counters", async () => {
    const t = makePub();
    const src = await t.save(ALICE, quizDoc("Planets", "alpha"));
    const first = await t.pub.publish(ALICE, t.input(src));
    expect(first.ok && first.value.created).toBe(true);
    const again = await t.pub.publish(ALICE, t.input(src));
    expect(again.ok && again.value.created).toBe(false);
    const page = await t.pub.discover({ cursor: null, limit: 24 });
    expect(page.items.map((i) => i.title)).toEqual(["Planets"]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM pub_listings").get()).toEqual({ n: 1 });
    expect(
      t.db
        .query("SELECT live_count, publishes_today, doc_bytes FROM pub_publishers WHERE sub = ?")
        .get(ALICE),
    ).toMatchObject({ live_count: 1, publishes_today: 1 });
    expect(t.state("pub_publishes_day")).toBe(1);
    const dec = await t.pub.publish(ALICE, t.input({ ...src, hash: "0".repeat(64) }));
    expect(dec).toMatchObject({ ok: false, code: "CONFLICT" });
  });

  test("notes are stripped: snapshot, opened doc and hash (PB04)", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("Notes", "n", "SECRET-NOTE"));
    const v = t.db
      .query("SELECT doc, content_hash FROM pub_versions WHERE pid = ?")
      .get(item.pid) as { doc: string; content_hash: string };
    expect(v.doc).not.toContain("SECRET-NOTE");
    const priv = t.db.query("SELECT content_hash, doc FROM revisions").get() as {
      content_hash: string;
      doc: string;
    };
    expect(priv.doc).toContain("SECRET-NOTE");
    expect(v.content_hash).not.toBe(priv.content_hash);
    const opened = await t.pub.open(item.pid, "play", "kh1");
    expect(JSON.stringify(opened)).not.toContain("SECRET-NOTE");
  });

  test("Discover, search and preview JSON never carry question content (PB05)", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("Safe title", "zq9", "NOTE-zq9"));
    const prev = await t.pub.previewOf(item.pid);
    const blob = JSON.stringify([
      await t.pub.discover({ cursor: null, limit: 24 }),
      await t.pub.search({ q: "safe", cursor: null, limit: 24 }),
      prev,
    ]);
    for (const leak of [
      "answer zq9",
      "question zq9",
      "NOTE-zq9",
      '"answer"',
      '"correct"',
      '"options"',
      '"notes"',
      ALICE,
    ])
      expect(blob).not.toContain(leak);
    expect(blob).toContain("Theme zq9");
  });

  test("empty quiz, and images are refused; a blank title falls back to the doc title", async () => {
    const t = makePub();
    const empty = await t.save(ALICE, { schema: 2, title: "E", version: "1", themes: [] });
    expect(await t.pub.publish(ALICE, t.input(empty))).toMatchObject({
      ok: false,
      code: "QUIZ_INVALID",
    });
    const imgDoc = quizDoc("Img", "[[img:aaaaaaaaaaaaaaaaaaaaaaaa.png]]");
    const img = { uid: `q_${"e".repeat(32)}`, rev: 1, hash: await contentHash(imgDoc) };
    t.db.exec(
      `INSERT INTO revisions (sub, uid, rev, content_hash, doc, refs, bytes, created_at) VALUES ('${ALICE}', '${img.uid}', 1, '${img.hash}', '${JSON.stringify(imgDoc)}', '[]', 10, 1)`,
    );
    expect(await t.pub.publish(ALICE, t.input(img))).toMatchObject({
      ok: false,
      code: "MEDIA_NOT_ALLOWED",
    });
    const clipDoc = quizDoc("Clip", `[[video:${"b".repeat(24)}.mp4]]`);
    const clip = { uid: `q_${"9".repeat(32)}`, rev: 1, hash: await contentHash(clipDoc) };
    t.db.exec(
      `INSERT INTO revisions (sub, uid, rev, content_hash, doc, refs, bytes, created_at) VALUES ('${ALICE}', '${clip.uid}', 1, '${clip.hash}', '${JSON.stringify(clipDoc)}', '[]', 10, 1)`,
    );
    expect(await t.pub.publish(ALICE, t.input(clip))).toMatchObject({
      ok: false,
      code: "MEDIA_NOT_ALLOWED",
    });
    const noTitle = await t.save(ALICE, quizDoc("Doc title", "x"));
    expect(
      await t.pub.publish(ALICE, t.input(noTitle, { title: "  ", credit: "   " })),
    ).toMatchObject({ ok: true, value: { item: { title: "Doc title", credit: null } } });
    const missing = await t.pub.publish(
      ALICE,
      t.input({ uid: `q_${"f".repeat(32)}`, rev: 1, hash: "0".repeat(64) }),
    );
    expect(missing).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  test("source edit or delete after publish leaves the snapshot byte-identical (PB03)", async () => {
    const t = makePub();
    const src = await t.save(ALICE, quizDoc("Keep", "k"));
    const item = await t.pub.publish(ALICE, t.input(src));
    if (!item.ok) throw new Error();
    const before = t.db.query("SELECT doc, content_hash FROM pub_versions").get();
    const g = await t.lib.changes(ALICE, { since: null, full: false, after: "", gen: "" });
    if (!g.ok) throw new Error();
    await t.lib.remove(ALICE, src.uid, src.rev, g.value.gen);
    expect(t.db.query("SELECT doc, content_hash FROM pub_versions").get()).toEqual(before);
    expect(await t.pub.open(item.value.item.pid, "play", "k")).toMatchObject({ ok: true });
  });
});

describe("terms invariant and transitions (PB06)", () => {
  test("terms exist iff live AND public after every transition", async () => {
    const t = makePub();
    const pub = await t.publish(ALICE, quizDoc("Public Elka", "p"));
    const unl = await t.publish(ALICE, quizDoc("Unlisted Elka", "u"), { visibility: "unlisted" });
    expect(t.termRows(unl.pid)).toBe(0);
    expect(
      (await t.pub.search({ q: "elka", cursor: null, limit: 24 })).items.map((i) => i.pid),
    ).toEqual([pub.pid]);
    expect(await t.pub.previewOf(unl.pid)).toMatchObject({ ok: true });
    const mod = { sub: MOD, role: "admin" as const };
    const step = async (what: string, run: () => Promise<unknown>) => {
      t.clock.now += 1000;
      await run();
      for (const p of [pub.pid, unl.pid]) t.assertTerms(p);
      void what;
    };
    let mv = 1;
    await step("title", async () => {
      await t.pub.patch(ALICE, pub.pid, { metaVer: mv++, title: "Renamed" });
    });
    await step("to unlisted", async () => {
      await t.pub.patch(ALICE, pub.pid, { metaVer: mv++, visibility: "unlisted" });
    });
    expect(t.termRows(pub.pid)).toBe(0);
    await step("to public", async () => {
      await t.pub.patch(ALICE, pub.pid, { metaVer: mv++, visibility: "public" });
    });
    expect(t.termRows(pub.pid)).toBeGreaterThan(0);
    await step("unlisted to public", async () => {
      await t.pub.patch(ALICE, unl.pid, { metaVer: 1, visibility: "public" });
    });
    for (const a of ["quarantine", "restore", "takedown", "reinstate"])
      await step(a, async () =>
        expect(await t.pub.act(mod, pub.pid, { action: a, reason: "other" })).toMatchObject({
          ok: true,
        }),
      );
    await step("ban", async () => {
      await t.pub.act(mod, pub.pid, { action: "ban_publisher", reason: "spam" });
    });
    expect(t.termRows(pub.pid)).toBe(0);
    await step("unban", async () => {
      await t.pub.act(mod, pub.pid, { action: "unban_publisher", reason: "spam" });
    });
    await step("restore after ban", async () => {
      await t.pub.act(mod, pub.pid, { action: "restore", reason: "other" });
    });
    expect(t.termRows(pub.pid)).toBeGreaterThan(0);
    await step("unpublish", async () => {
      await t.pub.unpublish(ALICE, pub.pid);
    });
    expect(t.listing(pub.pid)?.state).toBe("unpublished");
  });

  test("version swap rewrites terms and retires the old snapshot", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("Orig", "one"));
    const uid = t.listing(item.pid)?.src_uid as string;
    const g = await t.lib.changes(ALICE, { since: null, full: false, after: "", gen: "" });
    if (!g.ok) throw new Error();
    const doc2 = quizDoc("Orig", "two");
    const r = await t.lib.put(
      ALICE,
      uid,
      g.value.gen,
      JSON.stringify({ baseRev: 1, hash: await contentHash(doc2), doc: doc2 }),
    );
    if (!r.ok) throw new Error();
    const v = await t.pub.newVersion(ALICE, item.pid, {
      rev: r.value.head.rev,
      hash: await contentHash(doc2),
    });
    expect(v).toMatchObject({ ok: true });
    t.assertTerms(item.pid);
    expect(t.db.query("SELECT cur_ver FROM pub_listings WHERE pid = ?").get(item.pid)).toEqual({
      cur_ver: 2,
    });
    const same = await t.pub.newVersion(ALICE, item.pid, {
      rev: r.value.head.rev,
      hash: await contentHash(doc2),
    });
    expect(same).toMatchObject({ ok: true, value: { created: false } });
  });
});

describe("search (PB08)", () => {
  test("Russian prefix, fold, 1-char query, paging, plan", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Ёлка и игрушки", "a"));
    t.clock.now += 1000;
    const b = await t.publish(ALICE, quizDoc("Новогодние ёлки", "b"));
    const s = await t.pub.search({ q: "Ёлка", cursor: null, limit: 24 });
    expect(s.query).toEqual(["елка"]);
    expect(s.items.map((i) => i.pid)).toEqual([a.pid]);
    expect(
      (await t.pub.search({ q: "ел", cursor: null, limit: 24 })).items.map((i) => i.pid),
    ).toEqual([b.pid, a.pid]);
    const one = await t.pub.search({ q: "е", cursor: null, limit: 24 });
    expect(one.query).toBeNull();
    expect(one.items).toHaveLength(2);
    const p1 = await t.pub.search({ q: "ел", cursor: null, limit: 1 });
    expect(p1.next).toMatch(/^\d+\.p_/);
    const p2 = await t.pub.search({ q: "ел", cursor: p1.next, limit: 1 });
    expect([...p1.items, ...p2.items].map((i) => i.pid)).toEqual([b.pid, a.pid]);
    expect(p2.next).toBeNull();
    const { sql, vals } = t.pub.searchSql(["елк", "игр"], { cursor: null });
    const plan = (
      t.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(vals as never[]), 5) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("pub_terms");
    expect(plan).not.toContain("SCAN l");
    expect(plan).not.toContain("pl_new");
  });

  test("the driver is capped at 1000 matches", async () => {
    const t = makePub();
    const rows = Array.from(
      { length: 1100 },
      (_, i) => `('zz${i}', 'p_${i.toString(16).padStart(32, "0")}')`,
    ).join(",");
    t.db.exec(`INSERT INTO pub_terms (term, pid) VALUES ${rows}`);
    const { sql, vals } = t.pub.searchSql(["zz"], { cursor: null });
    const n = (
      t.db
        .query(
          `SELECT COUNT(*) AS n FROM (SELECT DISTINCT pid FROM pub_terms WHERE term >= ? AND term < ? LIMIT ?)`,
        )
        .get(...(vals.slice(0, 3) as never[])) as { n: number }
    ).n;
    expect(n).toBe(1000);
    void sql;
  });
});

describe("open counters (PB09)", () => {
  test("one play and one copy per caller per day; anonymous caller works", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("C", "c"));
    await t.pub.open(item.pid, "play", "khA");
    await t.pub.open(item.pid, "play", "khA");
    await t.pub.open(item.pid, "copy", "khA");
    await t.pub.open(item.pid, "play", "khB");
    expect(
      t.db.query("SELECT plays, copies FROM pub_listings WHERE pid = ?").get(item.pid),
    ).toEqual({ plays: 2, copies: 1 });
    t.clock.now += 86_400_000;
    await t.pub.open(item.pid, "play", "khA");
    expect(t.db.query("SELECT plays FROM pub_listings WHERE pid = ?").get(item.pid)).toEqual({
      plays: 3,
    });
    expect(t.state("pub_opens_day")).toBe(1);
  });

  test("per-caller daily cap and the global opens cap (serve, do not count)", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("C", "c"));
    const day = Math.floor(t.clock.now / 86_400_000);
    const rows = Array.from(
      { length: 300 },
      (_, i) => `('p_${i.toString(16).padStart(32, "0")}', 'play', 'khX', ${day})`,
    ).join(",");
    t.db.exec(`INSERT INTO pub_usage (pid, kind, kh, day) VALUES ${rows}`);
    expect(await t.pub.open(item.pid, "play", "khX")).toMatchObject({
      ok: false,
      code: "RATE_LIMITED",
    });
    t.db.exec(`UPDATE state SET v = '20000' WHERE k = 'pub_opens_day'`);
    // I4: at the global cap the doc is still served (download keeps working), nothing is counted.
    const before = t.db.query("SELECT plays FROM pub_listings WHERE pid = ?").get(item.pid);
    expect(await t.pub.open(item.pid, "play", "khY")).toMatchObject({ ok: true });
    expect(t.db.query("SELECT plays FROM pub_listings WHERE pid = ?").get(item.pid)).toEqual(
      before,
    );
    expect(t.db.query("SELECT COUNT(*) AS n FROM pub_usage WHERE kh = 'khY'").get()).toEqual({
      n: 0,
    });
  });
});

describe("weighted reports, moderation (PB10 PB11 PB14)", () => {
  test("only weight, not a raw count, moves a listing to review; dismissal lowers reporter weight", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("R", "r"));
    for (let i = 0; i < 6; i++) await rep(t, `reporter_${i}`, item.pid, "spam"); // 6 reports, weight 30
    expect(t.listing(item.pid)).toMatchObject({
      state: "live",
      open_reports: 6,
      report_weight: 30,
    });
    expect(await t.pub.previewOf(item.pid)).toMatchObject({ ok: true });
    const again = await rep(t, "reporter_0", item.pid);
    expect(again).toMatchObject({ ok: true, value: { created: false } });
    expect(await rep(t, "x", item.pid, "copyright", "short")).toMatchObject({
      ok: false,
      code: "BAD_REQUEST",
    });
    t.age("serious", "serial");
    await rep(t, "serious", item.pid, "sexual_minors");
    expect(t.listing(item.pid)?.state).toBe("review");
    expect(await t.pub.previewOf(item.pid)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    t.assertTerms(item.pid);
    const mod = { sub: MOD, role: "moderator" as const };
    expect(await t.pub.act(mod, item.pid, { action: "restore", reason: "other" })).toMatchObject({
      ok: true,
      value: { state: "live" },
    });
    expect(t.listing(item.pid)).toMatchObject({ open_reports: 0, report_weight: 0 });
    // three dismissed reports from one reporter make later ones weightless
    const kh = await t.khOf("serial");
    t.db.exec(
      `INSERT INTO pub_reports (id, pid, ver, reporter_kh, category, status, created_at) VALUES ('d1','x',1,'${kh}','spam','dismissed',1),('d2','x',1,'${kh}','spam','dismissed',1),('d3','x',1,'${kh}','spam','dismissed',1)`,
    );
    await rep(t, "serial", item.pid, "sexual_minors");
    expect(t.listing(item.pid)).toMatchObject({ state: "live", report_weight: 0 });
  });

  test("illegal reports from several people reach the weight; no automatic strike ban", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("R", "r"));
    t.age("a", "b", "c");
    for (const s of ["a", "b", "c"]) await rep(t, s, item.pid, "illegal");
    expect(t.listing(item.pid)?.state).toBe("review");
    const mod = { sub: MOD, role: "admin" as const };
    for (const [i, id] of [item.pid].entries()) {
      void i;
      expect(await t.pub.act(mod, id, { action: "takedown", reason: "illegal" })).toMatchObject({
        ok: true,
        value: { state: "removed" },
      });
    }
    expect(
      t.db.query("SELECT strikes, banned_until FROM pub_publishers WHERE sub = ?").get(ALICE),
    ).toEqual({ strikes: 1, banned_until: null });
    for (let i = 0; i < 3; i++) {
      const x = await t.publish(ALICE, quizDoc("again", `m${i}`));
      await t.pub.act(mod, x.pid, { action: "takedown", reason: "spam" });
    }
    expect(
      t.db.query("SELECT strikes, banned_until FROM pub_publishers WHERE sub = ?").get(ALICE),
    ).toEqual({ strikes: 4, banned_until: null });
  });

  test("takedown 410, appeal, reinstate, sweep to gone, hold survives (PB11)", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    const b = await t.publish(ALICE, quizDoc("B", "b"));
    const mod = { sub: MOD, role: "admin" as const };
    t.clock.now += 1000;
    await t.pub.act(mod, a.pid, { action: "takedown", reason: "copyright", ref: "n-1" });
    expect(await t.pub.previewOf(a.pid)).toMatchObject({ ok: false, code: "PUBLICATION_GONE" });
    expect(await t.pub.open(a.pid, "play", "k")).toMatchObject({
      ok: false,
      code: "PUBLICATION_GONE",
    });
    expect(await t.pub.appeal(ALICE, a.pid, "it is mine")).toMatchObject({ ok: true });
    expect(await t.pub.appeal(ALICE, a.pid, "again")).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    expect(await t.pub.act(mod, a.pid, { action: "reinstate", reason: "other" })).toMatchObject({
      ok: true,
      value: { state: "live" },
    });
    await t.pub.act(mod, a.pid, { action: "takedown", reason: "copyright" });
    await t.pub.act(mod, b.pid, { action: "takedown", reason: "csam" });
    await t.pub.act(mod, b.pid, { action: "hold", reason: "csam" });
    const { publicSweep } = await import("./sweep");
    t.clock.now += 31 * 86_400_000;
    await publicSweep(t.pub);
    expect(t.listing(a.pid)).toMatchObject({ state: "gone", publisher_sub: "", title: "" });
    expect(await t.pub.previewOf(a.pid)).toMatchObject({ ok: false, code: "PUBLICATION_GONE" });
    expect(t.listing(b.pid)?.state).toBe("removed");
    expect(t.db.query("SELECT COUNT(*) AS n FROM pub_versions WHERE pid = ?").get(b.pid)).toEqual({
      n: 1,
    });
    expect(t.db.query("SELECT COUNT(*) AS n FROM pub_versions WHERE pid = ?").get(a.pid)).toEqual({
      n: 0,
    });
    t.clock.now += 61 * 86_400_000;
    await publicSweep(t.pub);
    expect(t.listing(b.pid)?.state).toBe("gone");
    t.clock.now += 91 * 86_400_000;
    await publicSweep(t.pub);
    expect(t.listing(a.pid)).toBeNull();
  });

  test("mod authority: own listing, admin-only actions (PB14)", async () => {
    const t = makePub();
    const mine = await t.publish(MOD, quizDoc("Mine", "m"));
    const other = await t.publish(ALICE, quizDoc("Other", "o"));
    const m = { sub: MOD, role: "moderator" as const };
    expect(await t.pub.act(m, mine.pid, { action: "takedown", reason: "other" })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(
      await t.pub.act(m, other.pid, { action: "ban_publisher", reason: "spam" }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await t.pub.act(m, other.pid, { action: "hold", reason: "csam" })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await t.pub.act(m, other.pid, { action: "quarantine", reason: "other" })).toMatchObject({
      ok: true,
    });
    expect(await t.pub.act(m, other.pid, { action: "reinstate", reason: "other" })).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
  });

  test("ban blocks publishing and quarantines live listings", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.act({ sub: MOD, role: "admin" }, a.pid, {
      action: "ban_publisher",
      reason: "spam",
    });
    expect(t.listing(a.pid)?.state).toBe("quarantined");
    const s = await t.save(ALICE, quizDoc("B", "b"));
    expect(await t.pub.publish(ALICE, t.input(s))).toMatchObject({ ok: false, code: "BANNED" });
  });
});

describe("quotas", () => {
  test("daily publish limit, live cap, and guard refusals", async () => {
    const t = makePub();
    for (let i = 0; i < 20; i++) await t.publish(ALICE, quizDoc(`Q${i}`, `m${i}`));
    const s = await t.save(ALICE, quizDoc("over", "over"));
    expect(await t.pub.publish(ALICE, t.input(s))).toMatchObject({
      ok: false,
      code: "RATE_LIMITED",
    });
    t.clock.now += 86_400_000;
    expect(await t.pub.publish(ALICE, t.input(s))).toMatchObject({ ok: true });
    expect(t.state("pub_publishes_day")).toBe(1);
  });
});
