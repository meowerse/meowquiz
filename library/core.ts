import { canonicalQuizText, contentHash } from "../src/core/content-hash";
import { headerSizeAllowed } from "../src/core/image-size";
import { parseQuiz, requiredCapabilities } from "../src/core/quiz";
import { imageRefs, refsFromQuiz } from "../src/core/rich-text";
import { mediaKey, type BlobStore } from "./blob";
import { Commit, LIMITS, MediaName, RestoreBody, type ErrorCode } from "./protocol";
import type { Head, LibraryStore, MutationResult } from "./store-d1";

export interface Deps {
  store: LibraryStore;
  blob: BlobStore | null;
  now(): number;
  /** Fresh random hex (account `gen`). Injected so tests are deterministic. */
  randomHex(bytes: number): string;
  /** `LIBRARY_READONLY=1`: mutations answer READ_ONLY, `/changes` does not write. */
  readOnly: boolean;
}

export type Failure = {
  ok: false;
  code: ErrorCode;
  /** Extra reason; old clients ignore it and act on `code` only. */
  detail?: string;
  head?: Head;
  recent?: { rev: number; hash: string }[];
  missing?: string[];
};
export type Outcome<T> = { ok: true; value: T } | Failure;

const fail = (code: ErrorCode): Failure => ({ ok: false, code });
export const TEXT_ONLY_FAILURE: Failure = { ...fail("QUIZ_INVALID"), detail: "text_only" };
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const dayOf = (ms: number): number => Math.floor(ms / 86_400_000);

export interface ChangesQuery {
  since: number | null;
  full: boolean;
  after: string;
  gen: string;
}
export interface ChangesPage {
  gen: string;
  seq: number;
  more: boolean;
  reset?: true;
  items: Head[];
}

export class Library {
  private readonly d: Deps;
  constructor(deps: Deps) {
    this.d = deps;
  }

  /** Every request starts here: an erased account is 410 before anything else is read (R9). */
  async gate(sub: string, mutating: boolean): Promise<Failure | null> {
    if (await this.d.store.isErased(sub)) return fail("ACCOUNT_GONE");
    if (mutating && this.d.readOnly) return fail("READ_ONLY");
    return null;
  }

  async changes(sub: string, q: ChangesQuery): Promise<Outcome<ChangesPage>> {
    const { store } = this.d;
    // An empty list is indistinguishable from a wiped account: never answer one under read-only (R6).
    if (this.d.readOnly) return fail("READ_ONLY");
    let account = await store.ensureAccount(sub, this.d.randomHex(16), this.d.now());
    if (q.full) {
      const page = await store.liveAfter(sub, q.after);
      return ok({
        gen: account.gen,
        seq: page.seq,
        more: page.more,
        reset: true,
        items: page.heads,
      });
    }
    const since = q.since ?? 0;
    if (since > account.seq) {
      // A cursor from the future proves a rewind (D1 restore): rotate gen so no device pushes on reused revs.
      await store.rotateGen(sub, this.d.randomHex(16));
      account = (await store.account(sub)) ?? account;
    }
    if (q.gen !== account.gen || since < account.tomb_floor_seq || since > account.seq) {
      return ok({ gen: account.gen, seq: account.seq, more: true, reset: true, items: [] });
    }
    const page = await store.changesSince(sub, since);
    return ok({ gen: account.gen, seq: page.seq, more: page.more, items: page.heads });
  }

  async getQuiz(
    sub: string,
    uid: string,
    rev: number | null,
  ): Promise<Outcome<{ head: Head; rev: number; doc: unknown }>> {
    const head = await this.d.store.head(sub, uid);
    if (!head || head.deleted) return fail("NOT_FOUND");
    const row = await this.d.store.revisionDoc(sub, uid, rev ?? head.rev);
    if (!row) return fail("NOT_FOUND");
    if (!this.d.blob && (row.refs.length || imageRefs(row.doc).length)) return TEXT_ONLY_FAILURE;
    return ok({ head, rev: rev ?? head.rev, doc: JSON.parse(row.doc) as unknown });
  }

  async revisions(
    sub: string,
    uid: string,
  ): Promise<Outcome<{ rev: number; hash: string; bytes: number; createdAt: number }[]>> {
    const head = await this.d.store.head(sub, uid);
    if (!head || head.deleted) return fail("NOT_FOUND");
    return ok(await this.d.store.revisions(sub, uid));
  }

  /** `PUT /quizzes/:uid`. `bodyText` is already length-limited by the caller. */
  async put(
    sub: string,
    uid: string,
    gen: string,
    bodyText: string,
    writerCaps: ReadonlySet<string> = new Set(),
  ): Promise<Outcome<{ head: Head }>> {
    if (bodyText.length > LIMITS.docBytes * 2) return fail("TOO_LARGE"); // before any parse (CPU budget)
    let raw: unknown;
    try {
      raw = JSON.parse(bodyText);
    } catch {
      return fail("BAD_REQUEST");
    }
    const parsed = Commit.safeParse(raw);
    if (!parsed.success) return fail("QUIZ_INVALID");
    const commit = parsed.data;
    const text = canonicalQuizText(commit.doc);
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > LIMITS.docBytes) return fail("TOO_LARGE");
    if ((await contentHash(commit.doc)) !== commit.hash) return fail("HASH_MISMATCH");
    const refs = refsFromQuiz(parseQuiz(commit.doc, "q"));
    if (!this.d.blob && (refs.length || imageRefs(text).length)) return TEXT_ONLY_FAILURE;
    if (refs.length > LIMITS.refsPerQuiz || refs.some((r) => !MediaName.safeParse(r).success))
      return fail("QUIZ_INVALID");
    const downgrade = await this.downgradeOf(sub, uid, commit.doc, writerCaps, commit.baseRev);
    // The existing code on purpose: a pre-guard client retries an unknown code forever, but ends QUIZ_INVALID as not-synced.
    if (downgrade) return { ...fail("QUIZ_INVALID"), detail: downgrade };
    return this.commit(sub, uid, gen, commit.baseRev, commit.hash, text, refs, bytes);
  }

  /**
   * What a commit would drop from the head: any capability the head's CONTENT requires (variable options, an
   * unsupported question, schema >= 3, declared `requires`) that the new doc no longer carries. Race-free: a commit
   * only lands when the head is still `baseRev` (CAS in the store), and this reads that same head. null = nothing lost.
   * `writerCaps` = the parsed CAPABILITY_HEADER of the request; a client without it (older) keeps the full guard.
   */
  private async downgradeOf(
    sub: string,
    uid: string,
    doc: unknown,
    writerCaps: ReadonlySet<string>,
    baseRev: number,
  ): Promise<string | null> {
    const head = await this.d.store.head(sub, uid);
    if (!head || head.deleted) return null;
    if (head.rev !== baseRev) return null; // a stale writer: the store's CAS answers CONFLICT
    const row = await this.d.store.revisionDoc(sub, uid, head.rev);
    if (!row) return null;
    const old = requiredCapabilities(JSON.parse(row.doc));
    if (old.size === 0) return null;
    // A capability the writer declares is satisfied: that client knows how to preserve and edit it.
    const own = requiredCapabilities(doc);
    // schema 3 is never satisfied by a header: a schema-2 commit over a schema >= 3 head is always refused.
    if (old.has("schema-3") && !own.has("schema-3")) return "schema_downgrade";
    const kept = new Set([...own, ...writerCaps]);
    return [...old].every((c) => kept.has(c)) ? null : "capability_downgrade";
  }

  private async commit(
    sub: string,
    uid: string,
    gen: string,
    baseRev: number,
    hash: string,
    doc: string,
    refs: string[],
    bytes: number,
  ): Promise<Outcome<{ head: Head }>> {
    const { store } = this.d;
    const account = await store.account(sub);
    const now = this.d.now();
    if (account) {
      const today = account.day === dayOf(now);
      if (baseRev === 0 && account.quiz_count >= LIMITS.quizzes) return fail("QUOTA");
      if (account.doc_bytes + bytes > LIMITS.accountDocBytes) return fail("QUOTA");
      if (today && account.commits_today >= LIMITS.commitsPerDay) return fail("QUOTA");
    }
    return this.mutation(
      await store.commit({ sub, uid, baseRev, hash, doc, refs, bytes, gen, now }, dayOf(now)),
    );
  }

  async remove(
    sub: string,
    uid: string,
    baseRev: number,
    gen: string,
  ): Promise<Outcome<{ head: Head }>> {
    const now = this.d.now();
    return this.mutation(await this.d.store.remove(sub, uid, baseRev, gen, now, dayOf(now)));
  }

  /** Forward commit of an old revision (R12: live quizzes only). */
  async restore(
    sub: string,
    uid: string,
    gen: string,
    raw: unknown,
  ): Promise<Outcome<{ head: Head }>> {
    const body = RestoreBody.safeParse(raw);
    if (!body.success) return fail("BAD_REQUEST");
    const head = await this.d.store.head(sub, uid);
    if (!head || head.deleted) return fail("NOT_FOUND");
    const old = await this.d.store.revisionDoc(sub, uid, body.data.rev);
    if (!old) return fail("NOT_FOUND");
    if (!this.d.blob && (old.refs.length || imageRefs(old.doc).length)) return TEXT_ONLY_FAILURE;
    return this.commit(
      sub,
      uid,
      gen,
      body.data.baseRev,
      old.hash,
      old.doc,
      old.refs,
      new TextEncoder().encode(old.doc).byteLength,
    );
  }

  private mutation(result: MutationResult): Outcome<{ head: Head }> {
    return result.ok ? ok({ head: result.head }) : result;
  }

  // ---- media ----------------------------------------------------------------------------------

  async mediaMissing(sub: string, names: unknown): Promise<Outcome<{ missing: string[] }>> {
    if (!this.d.blob) return TEXT_ONLY_FAILURE;
    if (
      !Array.isArray(names) ||
      names.length > 64 ||
      names.some((n) => !MediaName.safeParse(n).success)
    )
      return fail("BAD_REQUEST");
    return ok({ missing: await this.d.store.missingRefs(sub, names as string[]) });
  }

  async putMedia(
    sub: string,
    name: string,
    bytes: Uint8Array,
    sha256Header: string,
  ): Promise<Outcome<{ created: boolean }>> {
    if (!this.d.blob) return TEXT_ONLY_FAILURE;
    if (!MediaName.safeParse(name).success) return fail("BAD_REQUEST");
    if (bytes.byteLength > LIMITS.mediaBytes) return fail("TOO_LARGE");
    const type = sniff(bytes);
    const ext = name.slice(name.lastIndexOf(".") + 1);
    if (
      !type ||
      (type === "jpg" ? ext !== "jpg" && ext !== "jpeg" : ext !== type) ||
      !headerSizeAllowed(bytes)
    )
      return fail("QUIZ_INVALID");
    if (!/^[0-9a-f]{64}$/.test(sha256Header) || !sha256Header.startsWith(name.slice(0, 24)))
      return fail("HASH_MISMATCH");
    const existing = await this.d.store.mediaRow(sub, name);
    const now = this.d.now();
    const day = dayOf(now);
    if (!existing) {
      const a = await this.d.store.account(sub);
      if (!a) return fail("GEN_MISMATCH");
      const today = a.day === day;
      if (
        a.media_bytes + bytes.byteLength > LIMITS.accountMediaBytes ||
        a.media_count + 1 > LIMITS.accountMediaCount
      )
        return fail("QUOTA");
      if (
        today &&
        (a.uploads_today >= LIMITS.uploadsPerDay ||
          a.upload_bytes_today + bytes.byteLength > LIMITS.uploadBytesPerDay)
      )
        return fail("QUOTA");
    }
    try {
      await this.d.blob.put(await mediaKey(sub, name), bytes, sha256Header); // the store verifies the digest
    } catch {
      return fail("HASH_MISMATCH");
    }
    await this.d.store.addMedia(sub, name, sha256Header, type, bytes.byteLength, now, day);
    return ok({ created: !existing });
  }

  async getMedia(sub: string, name: string): Promise<Outcome<{ bytes: Uint8Array; type: string }>> {
    if (!this.d.blob) return TEXT_ONLY_FAILURE;
    if (!MediaName.safeParse(name).success) return fail("NOT_FOUND");
    const row = await this.d.store.mediaRow(sub, name);
    if (!row || row.gc_at !== null) return fail("NOT_FOUND");
    const bytes = await this.d.blob.get(await mediaKey(sub, name));
    return bytes ? ok({ bytes, type: row.type }) : fail("NOT_FOUND");
  }

  async usage(sub: string): Promise<Outcome<Record<string, number>>> {
    const a = await this.d.store.account(sub);
    const day = dayOf(this.d.now());
    const today = a?.day === day;
    return ok({
      quizzes: a?.quiz_count ?? 0,
      quizzesMax: LIMITS.quizzes,
      docBytes: a?.doc_bytes ?? 0,
      docBytesMax: LIMITS.accountDocBytes,
      mediaBytes: a?.media_bytes ?? 0,
      mediaBytesMax: this.d.blob ? LIMITS.accountMediaBytes : 0,
      mediaCount: a?.media_count ?? 0,
      commitsToday: today ? (a?.commits_today ?? 0) : 0,
      commitsPerDay: LIMITS.commitsPerDay,
    });
  }

  // ---- room pins (the rooms Worker's service binding, spec 4) ---------------------------------

  /** Pins `names` for `roomId` until `until`. Names are validated here too: an invalid one cannot exist. */
  async pinMedia(
    sub: string,
    roomId: string,
    names: string[],
    until: number,
  ): Promise<
    | { ok: true }
    | { ok: false; code: "MEDIA_MISSING"; missing: string[] }
    | { ok: false; code: "GONE" }
  > {
    if (this.d.readOnly) throw new Error("library read-only"); // rooms answer a retryable 503
    const unique = [...new Set(names)];
    if (!this.d.blob && unique.length) return { ok: false, code: "MEDIA_MISSING", missing: unique };
    const invalid = unique.filter((n) => !MediaName.safeParse(n).success);
    if (invalid.length > 0 || unique.length > LIMITS.refsPerQuiz || !roomId || roomId.length > 128)
      return { ok: false, code: "MEDIA_MISSING", missing: invalid.length > 0 ? invalid : unique };
    return this.d.store.pinMedia(sub, roomId, unique, until);
  }

  async unpinMedia(roomId: string): Promise<void> {
    if (this.d.readOnly) throw new Error("library read-only");
    // Unexpected pins in text-only mode are evidence of prior storage use.
    if (this.d.blob) await this.d.store.unpinMedia(roomId);
  }

  /** Purge Phase B of an erased account: its pins go at once (the lifecycle receiver calls this). */
  async deletePins(sub: string): Promise<void> {
    if (this.d.readOnly) throw new Error("library read-only");
    // Unexpected pins in text-only mode are evidence of prior storage use.
    if (this.d.blob) await this.d.store.deletePins(sub);
  }

  /** Cron: media GC, deleting R2 objects of the rows the store reports as claimed. */
  async gc(budget = 20): Promise<number> {
    if (!this.d.blob) return 0;
    const gone = await this.d.store.gcMedia(this.d.now(), budget);
    if (gone.length > 0)
      await this.d.blob.delete(await Promise.all(gone.map((g) => mediaKey(g.sub, g.name))));
    return gone.length;
  }
}

/** Magic-byte sniff: the declared extension is never trusted. */
export function sniff(b: Uint8Array): "webp" | "png" | "jpg" | null {
  const at = (i: number, s: string): boolean =>
    [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b.length > 12 && at(0, "RIFF") && at(8, "WEBP")) return "webp";
  if (b.length > 8 && b[0] === 0x89 && at(1, "PNG")) return "png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  return null;
}
