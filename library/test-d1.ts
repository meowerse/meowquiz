import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { D1Like, D1Stmt } from "./d1";

type Values = (string | number | null)[];
interface Bound extends D1Stmt {
  sql: string;
  values: Values;
}

/** `bun:sqlite` behind the D1 surface; `batch` is one transaction that rolls back on error, like D1. */
export function d1FromBun(db: Database): D1Like {
  const make = (sql: string, values: Values = []): Bound => ({
    sql,
    values,
    bind: (...v) => make(sql, v as Values),
    first: async <T>() => (db.prepare(sql).get(...values) as T | null) ?? null,
    all: async <T>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => ({ meta: { changes: db.prepare(sql).run(...values).changes } }),
  });
  return {
    prepare: (sql) => make(sql),
    batch: async (statements) => {
      const out: { meta: { changes: number } }[] = [];
      db.transaction(() => {
        for (const stmt of statements as Bound[]) {
          out.push({ meta: { changes: db.prepare(stmt.sql).run(...stmt.values).changes } });
        }
      })();
      return out;
    },
  };
}

export function newTestDb(): { db: Database; d1: D1Like } {
  const db = new Database(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  return { db, d1: d1FromBun(db) };
}
