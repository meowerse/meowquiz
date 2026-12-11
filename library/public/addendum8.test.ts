import { describe, expect, test } from "bun:test";
import type { Quiz } from "../../src/contracts/quiz";
import { fingerprintText } from "./fingerprint";
import { eraseStatements } from "./lifecycle";
import { publicSweep } from "./sweep";
import { ALICE, BOB, MOD, makePub, quizDoc } from "./test-public";

const admin = { sub: MOD, role: "admin" as const };
const DAY = 86_400_000;
const rep = (
  t: ReturnType<typeof makePub>,
  sub: string,
  pid: string,
  category: "sexual_minors" | "spam" | "illegal" | "copyright" = "spam",
) => t.pub.report(sub, pid, { category, ver: 1, detail: "copyright claim text" });
const versions = (t: ReturnType<typeof makePub>, pid: string): number =>
  (t.db.query("SELECT COUNT(*) AS n FROM pub_versions WHERE pid = ?").get(pid) as { n: number }).n;
const tryPublish = async (
  t: ReturnType<typeof makePub>,
  sub: string,
  doc: Record<string, unknown>,
) => t.pub.publish(sub, t.input(await t.save(sub, doc)));

const choice = (text: string, options: string[], correctIndex: number, notes?: string) =>
  ({ type: "choice", text, options, correctIndex, ...(notes ? { notes } : {}) }) as const;
const mk = (title: string, id: string, q: ReturnType<typeof choice>): Quiz => ({
  schema: 2,
  id,
  title,
  version: "1",
  themes: [{ name: "Geo", questions: [q, { type: "text", text: "2 plus 2", answer: "4" }] }],
});

describe("canonical content fingerprint (Addendum 8)", () => {
  test("ignores ids, notes, title, case, unicode form, whitespace and option order; a real edit changes it", () => {
    const base = fingerprintText(
      mk("t", "x", choice("Capital of France?", ["Paris", "Rome", "Oslo", "Bern"], 0)),
    );
    const same = mk(
      "other",
      "y",
      choice("  CAPITAL\u00a0of   France?  ", ["bern", "OSLO", "Rome", "Paris"], 3, "host note"),
    );
    expect(fingerprintText(same)).toBe(base);
    const changed = mk(
      "t",
      "x",
      choice("Capital of France?", ["Paris", "Rome", "Oslo", "Bern"], 3),
    );
    expect(fingerprintText(changed)).not.toBe(base);
  });

  test("a copy under a new uid, or with trivial case/whitespace edits, is refused after a takedown; a real change is allowed", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Original", "bad"));
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "illegal" });
    const copy = await tryPublish(t, BOB, quizDoc("Original", "bad")); // new uid, other publisher
    expect(copy).toMatchObject({
      ok: false,
      code: "CONFLICT",
      contact: { content: "contact@alxnko.dev" },
    });
    expect(await tryPublish(t, BOB, quizDoc("Renamed copy", "BAD"))).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    expect(await tryPublish(t, BOB, quizDoc("Different", "good"))).toMatchObject({ ok: true });
  });

  test("still refused after the removed content is purged (hash-only record), and after erasure of the publisher", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("Original", "bad"));
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "illegal" });
    t.clock.now += 31 * DAY;
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(0);
    expect(await tryPublish(t, BOB, quizDoc("Original", "bad"))).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    const kh = await t.khOf(ALICE);
    await t.d1.batch(eraseStatements(t.d1, ALICE, kh, t.clock.now, kh));
    expect(await tryPublish(t, BOB, quizDoc("Original", "bad"))).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    const cols = (t.db.query("PRAGMA table_info(pub_fp_deny)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(["fp", "pid", "kind", "at"]); // nothing links the hash to a subject
  });

  test("a kept-unpublished listing with an open report blocks a copy; a plain withdrawal does not", async () => {
    const t = makePub();
    t.age("r1");
    const a = await t.publish(ALICE, quizDoc("A", "kept"));
    await rep(t, "r1", a.pid, "illegal");
    await t.pub.unpublish(ALICE, a.pid);
    expect(await tryPublish(t, BOB, quizDoc("A", "kept"))).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    const c = await t.publish(ALICE, quizDoc("C", "plain"));
    await t.pub.unpublish(ALICE, c.pid);
    t.clock.now += 1;
    expect(await tryPublish(t, BOB, quizDoc("C", "plain"))).toMatchObject({ ok: true });
  });

  test("a moderator can denylist the content of a live listing", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "deny"));
    expect(
      await t.pub.act(admin, a.pid, { action: "deny_content", reason: "other" }),
    ).toMatchObject({ ok: true });
    expect(await tryPublish(t, BOB, quizDoc("A", "deny"))).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    expect(await tryPublish(t, BOB, quizDoc("A", "other"))).toMatchObject({ ok: true });
  });
});

describe("evidence retention (Addendum 8)", () => {
  test("kept-unpublished content is not purged while a report is open; it goes one retention after the case closes", async () => {
    const t = makePub();
    t.age("r1");
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await rep(t, "r1", a.pid, "illegal");
    await t.pub.unpublish(ALICE, a.pid);
    t.clock.now += 40 * DAY;
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(1);
    expect(t.listing(a.pid)?.state).toBe("unpublished");
    await t.pub.act(admin, a.pid, { action: "dismiss", reason: "other" }); // case closed
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(0);
  });

  test("a removed listing with a pending appeal keeps its content until the appeal is decided, then one retention", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "other" });
    expect(await t.pub.appeal(ALICE, a.pid, "please")).toMatchObject({ ok: true });
    t.clock.now += 120 * DAY;
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(1);
    expect(await t.pub.act(admin, a.pid, { action: "uphold", reason: "other" })).toMatchObject({
      ok: true,
    });
    expect(await t.pub.appeal(ALICE, a.pid, "again")).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    t.clock.now += 10 * DAY;
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(1); // still inside the retention
    t.clock.now += 25 * DAY;
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(0);
  });

  test("without a case or appeal a removed listing is purged after the appeal window", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    await t.pub.act(admin, a.pid, { action: "takedown", reason: "other" });
    t.clock.now += 31 * DAY;
    await publicSweep(t.pub);
    expect(versions(t, a.pid)).toBe(0);
  });
});

describe("prioritised queue and reporter age (Addendum 8)", () => {
  test("severity first, then counted weight, then age, even when the automatic weight is capped", async () => {
    const t = makePub();
    t.age("old1");
    const older = await t.publish(ALICE, quizDoc("Older", "o")); // copyright from an aged reporter: weight 25
    await rep(t, "old1", older.pid, "copyright");
    t.clock.now += 1000;
    const young = await t.publish(BOB, quizDoc("Young", "y")); // illegal from a NEW account: capped to 25
    await rep(t, "new1", young.pid, "illegal");
    t.clock.now += 1000;
    const zero = await t.publish(BOB, quizDoc("Zero", "z")); // sexual_minors from a reporter with 3 dismissed reports: weight 0
    t.age("bad1");
    t.db.exec(
      `INSERT INTO pub_reports (id, pid, ver, reporter_kh, category, weight, status, created_at)
       VALUES ('d1','x',1,'${await t.khOf("bad1")}','spam',0,'dismissed',1),('d2','x',1,'${await t.khOf("bad1")}','spam',0,'dismissed',1),('d3','x',1,'${await t.khOf("bad1")}','spam',0,'dismissed',1)`,
    );
    await rep(t, "bad1", zero.pid, "sexual_minors");
    const q = (await t.pub.queue()).items;
    expect(q.map((i) => i.pid)).toEqual([zero.pid, young.pid, older.pid]);
    expect(q[0]).toMatchObject({ reportWeight: 0, severity: 100 });
    expect(q[1]).toMatchObject({ reportWeight: 25, severity: 40 });
  });

  test("verified account age from the Auth port replaces first_library_use when supplied", async () => {
    const t = makePub();
    const a = await t.publish(ALICE, quizDoc("A", "a"));
    t.pub.d.accountCreatedAt = async () => 1; // verified old account, never seen by the library
    await rep(t, "stranger", a.pid, "sexual_minors");
    expect(t.listing(a.pid)?.state).toBe("review"); // full weight 100
    const b = await t.publish(ALICE, quizDoc("B", "b"));
    t.pub.d.accountCreatedAt = async () => t.clock.now - 1000; // verified brand-new account
    await rep(t, "other", b.pid, "sexual_minors");
    expect(t.listing(b.pid)?.state).toBe("live"); // capped to 25
    expect(t.listing(b.pid)?.open_reports).toBe(1); // but the report is in the queue
  });
});
