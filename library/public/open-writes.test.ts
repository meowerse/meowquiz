import { describe, expect, test } from "bun:test";
import { contentHash } from "../../src/core/content-hash";
import type { D1Stmt } from "../d1";
import { dayOf } from "./core";
import { ALICE, makePub, quizDoc } from "./test-public";

type Bound = { sql: string; values: unknown[] };
const bound = (statements: D1Stmt[]): Bound[] => statements as unknown as Bound[];

/** Records the batches issued while `run` executes (the bun:sqlite test double keeps SQL text). */
async function recordBatches(
  t: ReturnType<typeof makePub>,
  run: () => Promise<unknown>,
): Promise<Bound[][]> {
  const original = t.d1.batch.bind(t.d1);
  const batches: Bound[][] = [];
  t.d1.batch = async (statements) => {
    batches.push(bound(statements));
    return original(statements);
  };
  try {
    await run();
  } finally {
    t.d1.batch = original;
  }
  return batches;
}

describe("public open write amplification (0005)", () => {
  test("a counted open is one state upsert plus the listing counter, unwritten on replay", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("Open", "o"));
    const batches = await recordBatches(t, () => t.pub.open(item.pid, "play", "khA"));
    expect(batches).toHaveLength(1);
    const sqls = (batches[0] ?? []).map((s) => s.sql);
    expect(sqls).toHaveLength(2);
    expect(sqls[0]).toContain("ON CONFLICT(k) DO UPDATE");
    expect(sqls[1]).toContain("UPDATE pub_listings SET plays = plays + 1");
    expect(sqls.join("\n")).not.toContain("INSERT OR IGNORE INTO state");
    expect(t.listing(item.pid)?.plays).toBe(1);
    expect(t.state("pub_opens_day")).toBe(1);
    expect(t.db.query("SELECT COUNT(*) AS n FROM pub_usage").get()).toEqual({ n: 1 });

    // Same (pid, kind, kh, day): the usage insert changes nothing, so no counter batch runs.
    const replay = await recordBatches(t, () => t.pub.open(item.pid, "play", "khA"));
    expect(replay).toEqual([]);
    expect(t.listing(item.pid)?.plays).toBe(1);
    expect(t.state("pub_opens_day")).toBe(1);
  });

  test("publish and newVersion keep one state day upsert", async () => {
    const t = makePub();
    const src = await t.save(ALICE, quizDoc("Pub", "p"));
    const publishBatches = await recordBatches(t, () => t.pub.publish(ALICE, t.input(src)));
    expect(publishBatches).toHaveLength(1);
    const pubSqls = (publishBatches[0] ?? []).map((s) => s.sql);
    expect(pubSqls.filter((s) => s.includes("ON CONFLICT(k) DO UPDATE"))).toHaveLength(1);
    expect(pubSqls.filter((s) => s.includes("INSERT OR IGNORE INTO state"))).toHaveLength(0);
    const item = t.listing(
      (t.db.query("SELECT pid FROM pub_listings").get() as { pid: string }).pid,
    );
    if (!item) throw new Error("listing missing");
    const pid = item.pid as string;
    const uid = item.src_uid as string;
    const g = await t.lib.changes(ALICE, { since: null, full: false, after: "", gen: "" });
    if (!g.ok) throw new Error();
    const d2 = quizDoc("Pub", "p2");
    const h2 = await contentHash(d2);
    const put = await t.lib.put(
      ALICE,
      uid,
      g.value.gen,
      JSON.stringify({ baseRev: 1, hash: h2, doc: d2 }),
    );
    if (!put.ok) throw new Error();
    const versionBatches = await recordBatches(t, () =>
      t.pub.newVersion(ALICE, pid, { rev: put.value.head.rev, hash: h2 }),
    );
    expect(versionBatches).toHaveLength(1);
    const verSqls = (versionBatches[0] ?? []).map((s) => s.sql);
    expect(verSqls.filter((s) => s.includes("ON CONFLICT(k) DO UPDATE"))).toHaveLength(1);
    expect(verSqls.filter((s) => s.includes("INSERT OR IGNORE INTO state"))).toHaveLength(0);
  });

  test("day rollover resets both daily counters without losing the current-day increment", async () => {
    const t = makePub();
    const day0 = dayOf(t.clock.now);
    const a = await t.publish(ALICE, quizDoc("Day0", "d0"));
    await t.pub.open(a.pid, "play", "khA");
    expect(t.state("pub_day")).toBe(day0);
    expect(t.state("pub_publishes_day")).toBe(1);
    expect(t.state("pub_opens_day")).toBe(1);

    t.clock.now += 86_400_000;
    const b = await t.publish(ALICE, quizDoc("Day1", "d1"));
    expect(t.state("pub_day")).toBe(day0 + 1);
    expect(t.state("pub_publishes_day")).toBe(1);
    expect(t.state("pub_opens_day")).toBe(0);
    await t.pub.open(b.pid, "play", "khA");
    expect(t.state("pub_publishes_day")).toBe(1);
    expect(t.state("pub_opens_day")).toBe(1);

    t.clock.now += 86_400_000;
    await t.pub.open(b.pid, "play", "khA");
    expect(t.state("pub_day")).toBe(day0 + 2);
    expect(t.state("pub_opens_day")).toBe(1);
    expect(t.state("pub_publishes_day")).toBe(0);
  });

  test("a counted open initializes missing state rows, and the global cap resets on the next day", async () => {
    const t = makePub();
    const item = await t.publish(ALICE, quizDoc("Init", "i"));
    t.db.exec("DELETE FROM state");
    expect(await t.pub.open(item.pid, "play", "khA")).toMatchObject({ ok: true });
    expect(t.state("pub_day")).toBe(dayOf(t.clock.now));
    expect(t.state("pub_opens_day")).toBe(1);
    expect(
      t.db
        .query(
          "SELECT COUNT(*) AS n FROM state WHERE k IN ('pub_doc_bytes','pub_media_bytes','pub_publishes_day','pub_opens_day','pub_day')",
        )
        .get(),
    ).toEqual({ n: 5 });

    t.db.exec("UPDATE state SET v = '20000' WHERE k = 'pub_opens_day'");
    const before = t.listing(item.pid)?.plays;
    expect(await t.pub.open(item.pid, "play", "khA")).toMatchObject({ ok: true });
    expect(t.listing(item.pid)?.plays).toBe(before); // at the cap: served, uncounted
    expect(t.state("pub_opens_day")).toBe(20000);

    t.clock.now += 86_400_000;
    expect(await t.pub.open(item.pid, "play", "khA")).toMatchObject({ ok: true });
    expect(t.state("pub_opens_day")).toBe(1);
    expect(t.listing(item.pid)?.plays).toBe(Number(before) + 1);
  });
});
