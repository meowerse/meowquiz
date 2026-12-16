import { contentHash } from "../../src/core/content-hash";
import type { BlobStore } from "../blob";
import { rawErasure, type Erasure } from "../erasure";
import { gen, makeLibrary } from "../test-harness";
import { PublicLibrary, type PublishInput } from "./core";
import { eraseStatements } from "./lifecycle";
import { khOfSecret } from "./routes";

export const ALICE = "acct_alice";
export const BOB = "acct_bob";
export const MOD = "acct_mod";

export const quizDoc = (title: string, marker = "m", notes?: string): Record<string, unknown> => ({
  schema: 2,
  title,
  version: "1",
  themes: [
    {
      name: `Theme ${marker}`,
      questions: [
        {
          type: "text",
          text: `question ${marker}`,
          answer: `answer ${marker}`,
          ...(notes ? { notes } : {}),
        },
      ],
    },
  ],
});

export const input = (
  s: { uid: string; rev: number; hash: string },
  o: Partial<PublishInput> = {},
): PublishInput => ({
  ...s,
  category: "general",
  language: "en",
  visibility: "public",
  ...o,
});

/** The private library (real `Library`) plus the public one on the SAME database and clock. */
export function makePub(
  over: { mediaOn?: boolean; erasure?: Erasure; blob?: BlobStore | null } = {},
) {
  const erasure = over.erasure ?? rawErasure;
  const h = makeLibrary({}, erasure);
  let n = 0;
  const pub = new PublicLibrary({
    d1: h.d1,
    blob: over.blob === undefined ? h.blob : over.blob,
    now: () => h.clock.now,
    randomHex: (b) => (0x1000 + ++n).toString(16).padStart(b * 2, "0"),
    erasure,
    khOf: khOfSecret("test-secret"),
    mediaOn: over.mediaOn ?? false,
  });
  let uidN = 0;
  /** Saves a private quiz and returns what a client would publish. */
  const save = async (
    sub: string,
    doc: Record<string, unknown>,
    uid = `q_${(++uidN).toString(16).padStart(32, "0")}`,
  ) => {
    const g = await gen(h.lib, sub);
    const hash = await contentHash(doc);
    const r = await h.lib.put(sub, uid, g, JSON.stringify({ baseRev: 0, hash, doc }));
    if (!r.ok) throw new Error(`put ${r.code}`);
    return { uid, rev: r.value.head.rev, hash };
  };
  const publish = async (
    sub: string,
    doc: Record<string, unknown>,
    o: Partial<PublishInput> = {},
  ) => {
    const r = await pub.publish(sub, input(await save(sub, doc), o));
    if (!r.ok) throw new Error(`publish ${r.code}`);
    return r.value.item;
  };
  const termRows = (pid: string): number =>
    (h.db.query("SELECT COUNT(*) AS n FROM pub_terms WHERE pid = ?").get(pid) as { n: number }).n;
  const listing = (pid: string) =>
    h.db.query("SELECT * FROM pub_listings WHERE pid = ?").get(pid) as Record<
      string,
      unknown
    > | null;
  /** PB06 invariant: `pub_terms` rows exist iff state = live AND visibility = public. */
  const assertTerms = (pid: string): void => {
    const l = listing(pid);
    const should = l?.state === "live" && l.visibility === "public";
    if (should !== termRows(pid) > 0)
      throw new Error(
        `terms invariant broken: state=${l?.state} vis=${l?.visibility} rows=${termRows(pid)}`,
      );
  };
  /** Reporters weigh at most 25 until their account is 24 h old: make these subs old. */
  const age = (...subs: string[]): void => {
    for (const sub of subs)
      h.db.exec(
        `INSERT OR IGNORE INTO pub_publishers (sub, created_at, day) VALUES ('${sub}', 1, 0)`,
      );
  };
  /** What the receiver's Phase A does: the KEYED erasure record plus the public cascade, with the raw sub. */
  const erase = async (sub: string): Promise<void> => {
    await h.d1
      .prepare("INSERT OR IGNORE INTO erased_subjects (sub, erased_at) VALUES (?, ?)")
      .bind(await erasure.record(sub), h.clock.now)
      .run();
    await h.d1.batch(
      eraseStatements(
        h.d1,
        sub,
        await pub.d.khOf(sub),
        h.clock.now,
        await pub.d.khOf(`sub:${sub}`),
      ),
    );
  };
  const state = (k: string): number =>
    Number((h.db.query("SELECT v FROM state WHERE k = ?").get(k) as { v: string } | null)?.v ?? 0);
  return {
    ...h,
    pub,
    erasure,
    erase,
    save,
    input,
    publish,
    termRows,
    age,
    listing,
    assertTerms,
    state,
    khOf: pub.d.khOf,
  };
}
