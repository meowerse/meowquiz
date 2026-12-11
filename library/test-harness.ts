import { rawErasure, type Erasure } from "./erasure";
import { contentHash } from "../src/core/content-hash";
import { MemoryBlob } from "./blob";
import { Library, type Deps } from "./core";
import { LibraryStore } from "./store-d1";
import { newTestDb } from "./test-d1";

export const SUB = "acct_alice";
export const GEN0 = "0".repeat(32);

export function makeLibrary(over: Partial<Deps> = {}, erasure: Erasure = rawErasure) {
  const { db, d1 } = newTestDb();
  const clock = { now: 1_800_000_000_000 };
  let counter = 0;
  const store = new LibraryStore(d1, erasure);
  const blob = new MemoryBlob();
  const lib = new Library({
    store,
    blob,
    now: () => clock.now,
    randomHex: (n) => (++counter).toString(16).padStart(n * 2, "0"),
    readOnly: false,
    ...over,
  });
  return { db, d1, clock, store, blob, lib };
}

export const uidOf = (n: number): string => `q_${n.toString(16).padStart(32, "0")}`;

export function doc(title = "T", text = "q"): Record<string, unknown> {
  return {
    schema: 2,
    title,
    version: "1",
    themes: [{ name: "A", questions: [{ type: "text", text, answer: "a" }] }],
  };
}

export async function body(d: unknown, baseRev: number): Promise<string> {
  return JSON.stringify({ baseRev, hash: await contentHash(d), doc: d });
}

export async function gen(lib: Library, sub = SUB): Promise<string> {
  const r = await lib.changes(sub, { since: null, full: false, after: "", gen: "" });
  if (!r.ok) throw new Error(r.code);
  return r.value.gen;
}
