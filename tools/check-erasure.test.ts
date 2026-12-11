import { describe, expect, test } from "bun:test";
import { scan } from "./check-erasure";

const bad = (sql: string): number => scan(`const q = \`${sql}\`;`).length;

describe("erasure guard fixtures", () => {
  test.each([
    "SELECT 1 FROM erased_subjects WHERE sub = ?",
    "SELECT 1 FROM erased_subjects WHERE erased_at > 0 AND sub = ?",
    "SELECT 1 FROM erased_subjects WHERE sub <> ?",
    "SELECT 1 FROM erased_subjects e WHERE e.sub = l.publisher_sub",
    "SELECT 1 FROM erased_subjects AS e WHERE e.erased_at > 0 AND e.sub = ?1",
    "SELECT l.* FROM pub_listings l JOIN erased_subjects e ON e.sub = l.publisher_sub",
    "SELECT l.* FROM pub_listings l LEFT JOIN erased_subjects ON erased_subjects.sub = l.publisher_sub",
    "SELECT * FROM x WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub = ?1)",
    "SELECT sub, erased_at FROM erased_subjects WHERE erased_at > ?",
    "SELECT e.sub FROM erased_subjects e ORDER BY e.sub LIMIT 5",
    "SELECT 1 FROM erased_subjects WHERE ? = sub",
    "SELECT l.* FROM pub_listings l JOIN erased_subjects e ON l.publisher_sub = e.sub",
    "SELECT l.* FROM pub_listings l JOIN erased_subjects ON l.publisher_sub = erased_subjects.sub",
    "SELECT l.* FROM pub_listings l JOIN erased_subjects e ON sub = l.publisher_sub",
    "SELECT 1 FROM erased_subjects WHERE sub IN (?)",
    "SELECT 1 FROM erased_subjects e WHERE e.sub IN (?1, ?2)",
  ])("flags: %s", (sql) => {
    expect(bad(sql)).toBeGreaterThan(0);
  });

  test.each([
    "SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?))",
    "NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?6))) AND NOT EXISTS (SELECT 1 FROM lifecycle_jobs WHERE sub = ?1 AND kind = 'wipe')",
    "NOT EXISTS (SELECT 1 FROM erased_subjects e WHERE e.sub IN (SELECT value FROM json_each(?))) AND x.sub = ?",
    "INSERT OR IGNORE INTO erased_subjects (sub, erased_at) VALUES (?, ?)",
    "SELECT 1 FROM erased_subjects WHERE erased_at < ?",
    "SELECT l.* FROM pub_listings l JOIN erased_subjects e ON e.sub IN (SELECT value FROM json_each(?))",
    "SELECT 1 FROM erased_subjects e JOIN lifecycle_jobs j ON j.sub = ? WHERE e.sub IN (SELECT value FROM json_each(?))",
    "SELECT 1 FROM pub_publishers WHERE sub = ? AND NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?)))",
  ])("allows: %s", (sql) => {
    expect(bad(sql)).toBe(0);
  });

  test("comments are ignored", () => {
    expect(scan("// FROM erased_subjects WHERE sub = ?\n/* erased_subjects.sub = x */")).toEqual(
      [],
    );
  });
});
