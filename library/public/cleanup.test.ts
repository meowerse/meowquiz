import { describe, expect, test } from "bun:test";
import { dayOf } from "./core";
import { CLEANUP_CHUNK, publicCron } from "./sweep";
import { ALICE, makePub, quizDoc } from "./test-public";

const count = (t: ReturnType<typeof makePub>, sql: string): number =>
  (t.db.query(`SELECT COUNT(*) AS n FROM ${sql}`).get() as { n: number }).n;
const rows = (n: number, fn: (i: number) => string): string =>
  Array.from({ length: n }, (_, i) => fn(i)).join(",");

describe("bounded hourly public cleanup (0005)", () => {
  test("each retention delete removes at most CLEANUP_CHUNK old rows per run and keeps live rows", async () => {
    const t = makePub();
    // Publish once so state rows exist and the cron has a normal listing to leave alone.
    await t.publish(ALICE, quizDoc("Clean", "c"));
    const now = t.clock.now;
    const today = dayOf(now);
    const oldUsageDay = today - 2;
    const keptUsageDay = today - 1;
    const old = CLEANUP_CHUNK + 3;
    t.db.transaction(() => {
      t.db.exec(
        `INSERT INTO pub_usage (pid, kind, kh, day) VALUES ${rows(old, (i) => `('pu','play','oldk${i}',${oldUsageDay})`)},('pu','play','kept',${keptUsageDay})`,
      );
      t.db.exec(
        `INSERT INTO pub_reports (id, pid, ver, reporter_kh, category, detail, weight, status, created_at, closed_at) VALUES ${rows(
          old,
          (i) => `('oldr${i}','p',1,'kh${i}','spam','',0,'dismissed',1,1)`,
        )},('openr','p',1,'khopen','spam','',0,'open',1,1),('keptr','p',1,'khkeep','spam','',0,'dismissed',1,${now})`,
      );
      t.db.exec(
        `INSERT INTO pub_fp_deny (fp, pid, kind, at) VALUES ${rows(old, (i) => `('oldfp${i}','p','takedown',1)`)},('keepdeny','p','deny',1),('keptake','p','takedown',${now})`,
      );
      t.db.exec(
        `INSERT INTO pub_mod_log (id, pid, action, reason, ref, actor_kh, at) VALUES ${rows(
          old,
          (i) => `('oldm${i}','p','a','r',NULL,'kh',1)`,
        )},('keptm','p','a','r',NULL,'kh',${now})`,
      );
    })();

    await publicCron(t.pub);
    expect(count(t, `pub_usage WHERE day < ${keptUsageDay}`)).toBe(3);
    expect(count(t, `pub_usage WHERE day = ${keptUsageDay}`)).toBe(1);
    expect(count(t, "pub_reports WHERE status <> 'open' AND closed_at = 1")).toBe(3);
    expect(count(t, "pub_reports WHERE status = 'open'")).toBe(1);
    expect(count(t, `pub_reports WHERE closed_at = ${now}`)).toBe(1);
    expect(count(t, "pub_fp_deny WHERE kind = 'takedown' AND at = 1")).toBe(3);
    expect(count(t, "pub_fp_deny WHERE kind = 'deny'")).toBe(1);
    expect(count(t, `pub_fp_deny WHERE kind = 'takedown' AND at = ${now}`)).toBe(1);
    expect(count(t, "pub_mod_log WHERE at = 1")).toBe(3);
    expect(count(t, `pub_mod_log WHERE at = ${now}`)).toBe(1);

    await publicCron(t.pub);
    expect(count(t, `pub_usage WHERE day < ${keptUsageDay}`)).toBe(0);
    expect(count(t, `pub_usage WHERE day = ${keptUsageDay}`)).toBe(1);
    expect(count(t, "pub_reports WHERE status <> 'open' AND closed_at = 1")).toBe(0);
    expect(count(t, "pub_reports WHERE status = 'open'")).toBe(1);
    expect(count(t, `pub_reports WHERE closed_at = ${now}`)).toBe(1);
    expect(count(t, "pub_fp_deny WHERE kind = 'takedown' AND at = 1")).toBe(0);
    expect(count(t, "pub_fp_deny WHERE kind = 'deny'")).toBe(1);
    expect(count(t, `pub_fp_deny WHERE kind = 'takedown' AND at = ${now}`)).toBe(1);
    expect(count(t, "pub_mod_log WHERE at = 1")).toBe(0);
    expect(count(t, `pub_mod_log WHERE at = ${now}`)).toBe(1);
  });
});
