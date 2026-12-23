import { hasMediaToken } from "../../src/core/rich-text";
import {
  distributionHeld,
  isReadOnly,
  parseQuiz,
  serializeQuizText,
  totalQuestions,
  validateQuiz,
} from "../../src/core/quiz";
import type { Quiz } from "../../src/contracts/quiz";
import type { BlobStore } from "../blob";
import type { D1Like, D1Stmt } from "../d1";
import type { Erasure } from "../erasure";
import { fingerprintText } from "./fingerprint";
import { putLedger, type LedgerEntry, type LedgerTarget } from "./ledger";
import {
  CONTACT,
  PUB_LIMITS as L,
  PUBLIC_NEW_CONTENT,
  REPORT_WEIGHT,
  type PubCode,
  type REPORT_CATEGORIES,
} from "./protocol";
import { listingTerms, queryTerms } from "./search";

export interface PubDeps {
  d1: D1Like;
  /** R2 media/ledger store; `null` in a text-only deployment (D1 only, no ledger, no media). */
  blob: BlobStore | null;
  now(): number;
  randomHex(bytes: number): string;
  /** HMAC-SHA256(PUB_KEY_SECRET, subject) hex[0:32]; subjects are `sub` or `ip:<addr>`. */
  khOf(subject: string): Promise<string>;
  /**
   * Same keying as the private library: `erased_subjects.sub` holds `v1:HMAC(sub)`, never the raw sub, so every
   * check recomputes `lookup(sub)` and binds it to `json_each(?)`. Never compare `erased_subjects.sub` to a raw sub.
   */
  erasure: Erasure;
  /** `PUBLIC_MEDIA=1`. Text-only publishing is the only active mode (Addendum 7). */
  mediaOn: boolean;
  /** `LIBRARY_READONLY=1`: no writes at all, including usage counters of an anonymous open. */
  readOnly?: boolean;
  /**
   * Port for VERIFIED account age from Auth (ms since the account was created, null = unknown). Not wired:
   * no Auth call exists for it yet. Until a caller supplies it, `first_library_use` is the age of a reporter.
   */
  accountCreatedAt?(sub: string): Promise<number | null>;
}

export type State =
  | "pending"
  | "review"
  | "live"
  | "quarantined"
  | "removed"
  | "unpublished"
  | "erased"
  | "gone";
export interface Row {
  pid: string;
  publisher_sub: string;
  src_uid: string;
  state: State;
  visibility: "public" | "unlisted";
  title: string;
  description: string;
  category: string;
  language: string;
  credit: string | null;
  cur_ver: number | null;
  meta_ver: number;
  theme_count: number;
  question_count: number;
  themes: string;
  has_media: number;
  plays: number;
  copies: number;
  open_reports: number;
  report_weight: number;
  hold: number;
  reason: string | null;
  appeal: string | null;
  appeal_at: number | null;
  purge_after: number | null;
  /** State before a takedown: `reinstate` goes back there, never to `live` by default (N1). */
  prev_state: string | null;
  created_at: number;
  published_at: number | null;
  updated_at: number;
  src_rev?: number | null;
}
export type Failure = {
  ok: false;
  code: PubCode;
  retryAfter?: number;
  item?: unknown;
  missing?: string[];
  contact?: typeof CONTACT;
};
export type Outcome<T> = { ok: true; value: T } | Failure;
const fail = (code: PubCode, extra: Partial<Failure> = {}): Failure => ({
  ok: false,
  code,
  ...extra,
});
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });

export const dayOf = (ms: number): number => Math.floor(ms / 86_400_000);
export const sha256Hex = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** Binds exactly the highest `?N` the SQL names (D1 must not see surplus parameters). */
export function stmt(d1: D1Like, sql: string, ...values: unknown[]): D1Stmt {
  const highest = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
  return d1.prepare(sql).bind(...(highest > 0 ? values.slice(0, highest) : values));
}

/** NFC, strip C0/C1 controls (newline kept only when `multiline`), trim. */
export function cleanText(s: string, multiline = false): string {
  const stripped = s.normalize("NFC").replace(multiline ? /(?!\n)\p{Cc}/gu : /\p{Cc}/gu, "");
  return stripped.trim();
}

const cutWord = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const at = head.lastIndexOf(" ");
  return (at > max / 2 ? head.slice(0, at) : head).trimEnd();
};

/**
 * Visible on Discover and in search. `erased_subjects` is keyed (HMAC), so a row-wise join on the raw
 * `publisher_sub` is impossible: the receiver's Phase A batch un-serves the listings atomically with the
 * erasure record (eraseStatements), and a purge job row (it keeps the RAW sub for 30 d after it is done)
 * hides any listing still tied to the account. That covers a listing that reappears while the job row
 * exists; a database rollback that removes the job row too is NOT covered until Auth's replayed purge
 * arrives (docs/LIBRARY-DEPLOY.md, restore).
 */
const LIVE_PUBLIC = `l.state = 'live' AND l.visibility = 'public'
  AND NOT EXISTS (SELECT 1 FROM lifecycle_jobs pj WHERE pj.sub = l.publisher_sub AND pj.kind = 'purge')`;

/** A banned publisher's rows are not served even before (or without) the quarantine sweep (N2). */
const NOT_BANNED = `AND NOT EXISTS (SELECT 1 FROM pub_publishers bp WHERE bp.sub = l.publisher_sub
  AND bp.banned_until IS NOT NULL AND bp.banned_until > ?)`;

export const card = (r: Row) => ({
  pid: r.pid,
  title: r.title,
  description: cutWord(r.description, 160),
  category: r.category,
  language: r.language,
  themeCount: r.theme_count,
  questionCount: r.question_count,
  hasMedia: r.has_media === 1,
  plays: r.plays,
  copies: r.copies,
  publishedAt: r.published_at ?? 0,
  credit: r.credit,
});
export const preview = (r: Row) => ({
  ...card(r),
  description: r.description,
  ver: r.cur_ver ?? 0,
  visibility: r.visibility,
  updatedAt: r.updated_at,
  themes: JSON.parse(r.themes) as { name: string; questions: number }[],
});
export const mineItem = (r: Row) => ({
  ...preview(r),
  state: r.state,
  srcUid: r.src_uid,
  srcRev: r.src_rev ?? 0,
  metaVer: r.meta_ver,
  reason: r.reason,
  appealed: r.appeal !== null,
  purgeAfter: r.purge_after,
  // Statement of reasons / contact for a notice or appeal (DSA shape, Addendum 7).
  ...(["removed", "quarantined", "review"].includes(r.state) ? { contact: CONTACT } : {}),
});

export interface Snapshot {
  text: string;
  hash: string;
  /** Canonical content fingerprint (fingerprint.ts), stored on every version. */
  fp: string;
  themes: { name: string; questions: number }[];
  questions: number;
}

/** Notes are presenter-only: stripped always. The hash is recomputed after the strip (PB04). */
export async function snapshotOf(doc: unknown): Promise<Snapshot | "empty" | "held"> {
  const quiz: Quiz = parseQuiz(doc, "q");
  // Distribution hold plus the client compatibility view: unknown/future content is refused.
  if (distributionHeld(quiz, PUBLIC_NEW_CONTENT)) return "held";
  if (quiz.themes.length === 0 || totalQuestions(quiz) === 0) return "empty";
  if (isReadOnly(quiz) || validateQuiz(quiz).length) return "held";
  for (const theme of quiz.themes)
    for (const q of theme.questions) {
      if (q.type === "unsupported") delete q.raw["notes"]; // presenter-only, whatever its type
      else delete q.notes;
    }
  const text = serializeQuizText(quiz);
  return {
    text,
    hash: await sha256Hex(text),
    fp: await sha256Hex(fingerprintText(quiz)),
    themes: quiz.themes.map((t) => ({ name: t.name, questions: t.questions.length })),
    questions: totalQuestions(quiz),
  };
}

export interface PublishInput {
  uid: string;
  rev: number;
  hash: string;
  title?: string | undefined;
  description?: string | undefined;
  category: string;
  language: string;
  visibility: "public" | "unlisted";
  credit?: string | null | undefined;
}
export interface Page {
  items: ReturnType<typeof card>[];
  next: string | null;
  query: string[] | null;
}

/** Guard shared by every publish-class batch: ?1 sub ?2 pid ?3 now ?4 day ?5 bytes ?6 erasure lookup (JSON array). */
const GUARD = (newListing: boolean): string => `
  NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?6)))
  AND NOT EXISTS (SELECT 1 FROM lifecycle_jobs WHERE sub = ?1 AND kind = 'wipe' AND phase <> 'done')
  AND NOT EXISTS (SELECT 1 FROM pub_publishers WHERE sub = ?1 AND banned_until IS NOT NULL AND banned_until > ?3)
  ${newListing ? `AND COALESCE((SELECT live_count FROM pub_publishers WHERE sub = ?1), 0) < ${L.livePublications}` : ""}
  AND COALESCE((SELECT doc_bytes FROM pub_publishers WHERE sub = ?1), 0) + ?5 <= ${L.publisherDocBytes}
  AND CAST(COALESCE((SELECT v FROM state WHERE k = 'pub_doc_bytes'), '0') AS INTEGER) + ?5 <= ${L.globalDocBytes}
  AND COALESCE((SELECT CASE WHEN day = ?4 THEN publishes_today ELSE 0 END FROM pub_publishers WHERE sub = ?1), 0) < ${L.publishesPerDay}
  AND CAST(COALESCE((SELECT v FROM state WHERE k = 'pub_publishes_day'), '0') AS INTEGER) < ${L.globalPublishesPerDay}`;

const SEVERITY_SQL = `COALESCE((SELECT MAX(CASE r.category ${Object.entries(REPORT_WEIGHT)
  .map(([c, w]) => `WHEN '${c}' THEN ${w}`)
  .join(
    " ",
  )} ELSE 0 END) FROM pub_reports r WHERE r.pid = pub_listings.pid AND r.status = 'open'), 0)`;

const range = (t: string): [string, string] => [t, `${t}\u{10FFFF}`];

export class PublicLibrary {
  readonly d: PubDeps;
  constructor(deps: PubDeps) {
    this.d = deps;
  }
  private s(sql: string, ...values: unknown[]): D1Stmt {
    return stmt(this.d.d1, sql, ...values);
  }
  private one<T>(sql: string, ...values: unknown[]): Promise<T | null> {
    return this.s(sql, ...values).first<T>();
  }
  /** Erased? Recomputes the keyed id (see `PubDeps.erasure`). */
  private async isErased(sub: string): Promise<boolean> {
    return (
      (await this.one(
        "SELECT 1 AS x FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?))",
        await this.d.erasure.lookup(sub),
      )) !== null
    );
  }
  private many<T>(sql: string, ...values: unknown[]): Promise<T[]> {
    return this.s(sql, ...values)
      .all<T>()
      .then((r) => r.results);
  }

  // ---- global day counters + breaker ------------------------------------------------------------

  /**
   * One statement initializes the global counter rows and rolls the day only when `pub_day` differs, so a
   * same-day publish writes none of them. `opens` folds the hot open increment into the same upsert (one
   * state row changed per counted open); the `WHERE` clauses skip same-value upserts.
   */
  private dayStatement(now: number, opens = 0): D1Stmt {
    const day = String(dayOf(now));
    return this.s(
      `INSERT INTO state (k, v) VALUES
         ('pub_doc_bytes', '0'), ('pub_media_bytes', '0'), ('pub_publishes_day', '0'),
         ('pub_opens_day', CAST(?2 AS TEXT)), ('pub_day', ?1)
       ON CONFLICT(k) DO UPDATE SET v = CASE
         WHEN state.k = 'pub_day' THEN ?1
         WHEN state.k = 'pub_opens_day' THEN CAST(CASE
           WHEN COALESCE((SELECT v FROM state WHERE k = 'pub_day'), '') = ?1
           THEN CAST(state.v AS INTEGER) + ?2 ELSE ?2 END AS TEXT)
         WHEN state.k = 'pub_publishes_day' THEN CASE
           WHEN COALESCE((SELECT v FROM state WHERE k = 'pub_day'), '') = ?1 THEN state.v ELSE '0' END
         ELSE state.v END
       WHERE (state.k = 'pub_day' AND state.v <> ?1)
         OR (state.k = 'pub_publishes_day'
             AND COALESCE((SELECT v FROM state WHERE k = 'pub_day'), '') <> ?1 AND state.v <> '0')
         OR (state.k = 'pub_opens_day'
             AND (COALESCE((SELECT v FROM state WHERE k = 'pub_day'), '') <> ?1 OR ?2 <> 0))`,
      day,
      opens,
    );
  }
  private async counter(k: string, now: number): Promise<number> {
    const r = await this.one<{ day: string | null; v: string | null }>(
      "SELECT (SELECT v FROM state WHERE k = 'pub_day') AS day, (SELECT v FROM state WHERE k = ?) AS v",
      k,
    );
    if (k.endsWith("_day") && r?.day !== String(dayOf(now))) return 0;
    return Number(r?.v ?? 0);
  }
  /** Owner kill switch: `INSERT OR REPLACE INTO state VALUES ('pub_breaker','1')` sheds every public route (503). */
  async breakerOpen(): Promise<boolean> {
    return (
      (await this.one<{ v: string }>("SELECT v FROM state WHERE k = 'pub_breaker'"))?.v === "1"
    );
  }

  // ---- anonymous reads --------------------------------------------------------------------------

  private page(rows: Row[], limit: number, query: string[] | null): Page {
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map(card),
      next: rows.length > limit && last ? `${last.published_at}.${last.pid}` : null,
      query,
    };
  }
  private filters(
    f: { category?: string | undefined; language?: string | undefined; cursor: string | null },
    vals: unknown[],
  ): string {
    let where = "";
    if (f.category) {
      where += " AND l.category = ?";
      vals.push(f.category);
    }
    if (f.language) {
      where += " AND l.language = ?";
      vals.push(f.language);
    }
    return where + this.keyset(f.cursor, vals);
  }
  private keyset(cursor: string | null, vals: unknown[]): string {
    if (!cursor) return "";
    const [at, pid] = cursor.split(".") as [string, string];
    vals.push(Number(at), Number(at), pid);
    return " AND (l.published_at < ? OR (l.published_at = ? AND l.pid < ?))";
  }

  async discover(f: {
    category?: string | undefined;
    language?: string | undefined;
    cursor: string | null;
    limit: number;
  }): Promise<Page> {
    const vals: unknown[] = [this.d.now()];
    let where = NOT_BANNED;
    where += this.filters(f, vals);
    const rows = await this.many<Row>(
      `SELECT l.* FROM pub_listings l WHERE ${LIVE_PUBLIC}${where}
       ORDER BY l.published_at DESC, l.pid DESC LIMIT ?`,
      ...vals,
      f.limit + 1,
    );
    return this.page(rows, f.limit, null);
  }

  /** SQL of a prefix search (exported for the EXPLAIN QUERY PLAN test). */
  searchSql(
    terms: string[],
    f: { category?: string | undefined; language?: string | undefined; cursor: string | null },
  ): { sql: string; vals: unknown[] } {
    const at = terms.reduce(
      (best, t, i) => ([...t].length > [...(terms[best] ?? "")].length ? i : best),
      0,
    );
    const longest = terms[at] ?? "";
    const vals: unknown[] = [...range(longest), L.driverCap, this.d.now()];
    let where = NOT_BANNED;
    for (const t of terms.filter((_, i) => i !== at)) {
      where +=
        " AND EXISTS (SELECT 1 FROM pub_terms t WHERE t.pid = l.pid AND t.term >= ? AND t.term < ?)";
      vals.push(...range(t));
    }
    where += this.filters(f, vals);
    return {
      // Driver first: the explicit CROSS JOIN keeps the planner on the pub_terms primary-key range.
      sql: `SELECT l.* FROM (SELECT DISTINCT pid FROM pub_terms WHERE term >= ? AND term < ? LIMIT ?) d
        CROSS JOIN pub_listings l ON l.pid = d.pid
        WHERE ${LIVE_PUBLIC}${where} ORDER BY l.published_at DESC, l.pid DESC LIMIT ?`,
      vals,
    };
  }

  async search(f: {
    q: string;
    category?: string | undefined;
    language?: string | undefined;
    cursor: string | null;
    limit: number;
  }): Promise<Page> {
    const terms = queryTerms(f.q);
    if (terms.length === 0) return this.discover(f);
    const { sql, vals } = this.searchSql(terms, f);
    const rows = await this.many<Row>(sql, ...vals, f.limit + 1);
    return this.page(rows, f.limit, terms);
  }

  private async byPid(pid: string): Promise<Row | null> {
    return this.one<Row>("SELECT * FROM pub_listings WHERE pid = ?", pid);
  }
  /** A pid a stranger may see: live (public or unlisted) and not erased. 404 hides every other non-removed state. */
  private async visible(pid: string): Promise<Outcome<Row>> {
    const r = await this.byPid(pid);
    if (!r) return fail("NOT_FOUND");
    if (r.state === "removed" || r.state === "unpublished" || r.state === "gone")
      return fail("PUBLICATION_GONE");
    if (r.state !== "live") return fail("NOT_FOUND");
    if (r.publisher_sub && (await this.isErased(r.publisher_sub))) return fail("NOT_FOUND");
    if (
      r.publisher_sub &&
      (await this.one(
        "SELECT 1 AS x FROM pub_publishers WHERE sub = ? AND banned_until IS NOT NULL AND banned_until > ?",
        r.publisher_sub,
        this.d.now(),
      ))
    )
      return fail("NOT_FOUND");
    return ok(r);
  }

  async previewOf(
    pid: string,
  ): Promise<Outcome<{ body: ReturnType<typeof preview>; etag: string }>> {
    const r = await this.visible(pid);
    if (!r.ok) return r;
    const row = r.value;
    return ok({
      body: preview(row),
      etag: `W/"${row.pid}.${row.cur_ver}.${row.meta_ver}.${row.plays}.${row.copies}"`,
    });
  }

  // ---- open (Play / Copy fetch, anonymous) -------------------------------------------------------

  /** `kh` is the HMAC of the caller's IP (anonymous). A GET never counts; this POST does, once per (pid, kind, kh, day). */
  async open(pid: string, intent: "play" | "copy", kh: string) {
    const r = await this.visible(pid);
    if (!r.ok) return r;
    const row = r.value;
    const now = this.d.now();
    const day = dayOf(now);
    // Global cap reached or LIBRARY_READONLY: still serve the document, just stop writing counters (I4, M2).
    const counting =
      !this.d.readOnly && (await this.counter("pub_opens_day", now)) < L.globalOpensPerDay;
    const v = await this.one<{ ver: number; content_hash: string; doc: string; refs: string }>(
      "SELECT ver, content_hash, doc, refs FROM pub_versions WHERE pid = ? AND ver = ? AND state = 'ready'",
      pid,
      row.cur_ver,
    );
    if (!v) return fail("NOT_FOUND");
    const used = await this.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM pub_usage WHERE kh = ? AND day = ?",
      kh,
      day,
    );
    if ((used?.n ?? 0) >= L.opensPerDay) return fail("RATE_LIMITED");
    // Row first, counter second: a crash between them under-counts once and can never double-count.
    const ins = counting
      ? await this.s(
          "INSERT OR IGNORE INTO pub_usage (pid, kind, kh, day) VALUES (?, ?, ?, ?)",
          pid,
          intent,
          kh,
          day,
        ).run()
      : { meta: { changes: 0 } };
    if (ins.meta.changes === 1) {
      await this.d.d1.batch([
        this.dayStatement(now, 1),
        this.s(
          intent === "play"
            ? "UPDATE pub_listings SET plays = plays + 1 WHERE pid = ? AND state = 'live'"
            : "UPDATE pub_listings SET copies = copies + 1 WHERE pid = ? AND state = 'live'",
          pid,
        ),
      ]);
    }
    return ok({
      pid,
      ver: v.ver,
      hash: v.content_hash,
      doc: JSON.parse(v.doc) as unknown,
      media: JSON.parse(v.refs) as string[],
    });
  }

  // ---- publisher: publish / version / patch / unpublish / appeal ----------------------------------

  private async publisherState(sub: string) {
    return this.one<{ banned_until: number | null }>(
      "SELECT banned_until FROM pub_publishers WHERE sub = ?",
      sub,
    );
  }

  /** Reads the chosen private revision from the primary and proves the client published what it saw. */
  private async source(
    sub: string,
    uid: string,
    rev: number,
    hash: string,
  ): Promise<Outcome<Snapshot & { refs: string[] }>> {
    const row = await this.one<{ doc: string; content_hash: string }>(
      "SELECT doc, content_hash FROM revisions WHERE sub = ? AND uid = ? AND rev = ?",
      sub,
      uid,
      rev,
    );
    if (!row) return fail("NOT_FOUND");
    if (row.content_hash !== hash) return fail("CONFLICT");
    const snap = await snapshotOf(JSON.parse(row.doc));
    if (snap === "empty" || snap === "held") return fail("QUIZ_INVALID");
    if (new TextEncoder().encode(snap.text).length > L.docBytes) return fail("TOO_LARGE");
    const hasImg = hasMediaToken(snap.text);
    // shortcut: public images stay disabled (Addendum 7); the pipeline lives in media.ts, not wired to publish.
    if (hasImg) return fail("MEDIA_NOT_ALLOWED");
    return ok({ ...snap, refs: [] });
  }

  /** Term inserts, SQL-guarded by the live+public predicate AND by `guard` (the write that justifies them landed). */
  private termStatements(
    pid: string,
    row: { title: string; description: string; themes: { name: string }[] },
    guard = "1 = 1",
    guardVals: unknown[] = [],
  ): D1Stmt[] {
    return listingTerms(
      row.title,
      row.themes.map((t) => t.name),
      row.description,
    ).map((t) =>
      this.s(
        `INSERT OR IGNORE INTO pub_terms (term, pid) SELECT ?, ? WHERE ${guard} AND EXISTS
         (SELECT 1 FROM pub_listings WHERE pid = ? AND state = 'live' AND visibility = 'public')`,
        t,
        pid,
        ...guardVals,
        pid,
      ),
    );
  }

  private async mineRow(sub: string, pid: string): Promise<Row | null> {
    return this.one<Row>(
      `SELECT l.*, (SELECT src_rev FROM pub_versions v WHERE v.pid = l.pid AND v.ver = l.cur_ver) AS src_rev
       FROM pub_listings l WHERE l.pid = ? AND l.publisher_sub = ? AND ? <> ''`,
      pid,
      sub,
      sub,
    );
  }

  private async whyRefused(sub: string, now: number): Promise<Failure> {
    if (await this.isErased(sub)) return fail("ACCOUNT_GONE");
    if (
      await this.one(
        "SELECT 1 AS x FROM lifecycle_jobs WHERE sub = ? AND kind = 'wipe' AND phase <> 'done'",
        sub,
      )
    )
      return fail("RETRY_LATER");
    const p = await this.one<{
      banned_until: number | null;
      live_count: number;
      day: number;
      publishes_today: number;
    }>(
      "SELECT banned_until, live_count, day, publishes_today FROM pub_publishers WHERE sub = ?",
      sub,
    );
    if (p?.banned_until && p.banned_until > now) return fail("BANNED", { contact: CONTACT });
    if ((await this.counter("pub_publishes_day", now)) >= L.globalPublishesPerDay)
      return fail("RETRY_LATER", {
        retryAfter: Math.ceil(((dayOf(now) + 1) * 86_400_000 - now) / 1000),
      });
    if (p && p.day === dayOf(now) && p.publishes_today >= L.publishesPerDay)
      return fail("RATE_LIMITED");
    return fail("QUOTA");
  }

  async publish(
    sub: string,
    b: PublishInput,
  ): Promise<Outcome<{ item: ReturnType<typeof mineItem>; created: boolean }>> {
    if (!sub) throw new Error("empty sub");
    const now = this.d.now();
    const banned = await this.publisherState(sub);
    if (banned?.banned_until && banned.banned_until > now)
      return fail("BANNED", { contact: CONTACT });
    const src = await this.source(sub, b.uid, b.rev, b.hash);
    if (!src.ok) return src;
    const snap = src.value;
    const title = cleanText(b.title ?? "") || cleanText(parseQuiz(JSON.parse(snap.text)).title);
    if (!title) return fail("BAD_REQUEST");
    // A taken-down row, or an unpublished one still kept for moderation, blocks a fresh pid for the same
    // source: re-publishing must not be a way around a takedown or a pending report (N3).
    if (await this.blockedFp(snap.fp, now, "")) return fail("CONFLICT", { contact: CONTACT });
    const existing = await this.one<Row>(
      `SELECT * FROM pub_listings WHERE publisher_sub = ? AND src_uid = ?
         AND (state IN ('pending','review','live','quarantined','removed')
           OR (state = 'unpublished' AND purge_after IS NOT NULL AND purge_after > ?))`,
      sub,
      b.uid,
      now,
    );
    if (existing && (existing.state === "removed" || existing.state === "unpublished"))
      return fail("CONFLICT");
    if (existing) return this.sameOrConflict(sub, existing, snap.hash);
    const pid = `p_${this.d.randomHex(16)}`;
    const description = cleanText(b.description ?? "", true);
    const credit = cleanText(b.credit ?? "") || null;
    const bytes = new TextEncoder().encode(snap.text).length;
    const day = dayOf(now);
    const g = GUARD(true);
    const base = [sub, pid, now, day, bytes, await this.d.erasure.lookup(sub)];
    const landed = `EXISTS (SELECT 1 FROM pub_listings WHERE pid = ?2 AND state = 'live')`;
    const row = { title, description, themes: snap.themes };
    try {
      const res = await this.d.d1.batch([
        this.dayStatement(now),
        this.s(
          `INSERT OR IGNORE INTO pub_publishers (sub, created_at, day) SELECT ?1, ?3, ?4 WHERE
           NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?6)))
           AND NOT EXISTS (SELECT 1 FROM lifecycle_jobs WHERE sub = ?1 AND kind = 'wipe' AND phase <> 'done')`,
          ...base,
        ),
        this.s(
          `INSERT INTO pub_listings (pid, publisher_sub, src_uid, state, visibility, title, description, category, language,
             credit, cur_ver, theme_count, question_count, themes, has_media, created_at, published_at, updated_at)
           SELECT ?2, ?1, ?7, 'live', ?8, ?9, ?10, ?11, ?12, ?13, 1, ?14, ?15, ?16, 0, ?3, ?3, ?3 WHERE ${g}`,
          ...base,
          b.uid,
          b.visibility,
          title,
          description,
          b.category,
          b.language,
          credit,
          snap.themes.length,
          snap.questions,
          JSON.stringify(snap.themes),
        ),
        this.s(
          `INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at, fp)
           SELECT ?2, 1, ?7, ?8, ?9, '[]', ?5, 'ready', ?3, ?10 WHERE ${landed}`,
          ...base,
          b.rev,
          snap.hash,
          snap.text,
          snap.fp,
        ),
        ...this.termStatements(pid, row),
        // Counters last (CL I1): each is guarded by the listing this very batch inserted.
        this.s(
          `UPDATE pub_publishers SET
             publishes_today = CASE WHEN day = ?4 THEN publishes_today + 1 ELSE 1 END,
             opens_today = CASE WHEN day = ?4 THEN opens_today ELSE 0 END,
             reports_today = CASE WHEN day = ?4 THEN reports_today ELSE 0 END,
             day = ?4, live_count = live_count + 1, doc_bytes = doc_bytes + ?5
           WHERE sub = ?1 AND ${landed}`,
          ...base,
        ),
        this.s(
          `UPDATE state SET v = CAST(CAST(v AS INTEGER) + ?5 AS TEXT) WHERE k = 'pub_doc_bytes' AND ${landed}`,
          ...base,
        ),
        this.s(
          `UPDATE state SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) WHERE k = 'pub_publishes_day' AND ${landed}`,
          ...base,
        ),
      ]);
      // [0] day upsert, [1] publisher init, [2] listing insert.
      if ((res[2]?.meta.changes ?? 0) === 0) return this.whyRefused(sub, now);
    } catch {
      // pl_src unique race (lost ack / double submit): answer with what is there.
      const raced = await this.one<Row>(
        "SELECT * FROM pub_listings WHERE publisher_sub = ? AND src_uid = ? AND state IN ('pending','review','live','quarantined')",
        sub,
        b.uid,
      );
      if (raced) return this.sameOrConflict(sub, raced, snap.hash);
      throw new Error("publish failed");
    }
    const made = await this.mineRow(sub, pid);
    return made ? ok({ item: mineItem(made), created: true }) : fail("INTERNAL");
  }

  /**
   * Content that matches a taken-down listing may not be published again, under any id (Addendum 8):
   * the denylist (moderator entries and the hash-only record a takedown leaves when its content is purged),
   * or a listing still holding the content as removed, quarantined or kept-unpublished for moderation.
   * Check-then-write: a takedown landing between this read and the insert is caught by the next publish.
   */
  private async blockedFp(fp: string, now: number, exceptPid: string): Promise<boolean> {
    return !!(await this.one(
      `SELECT 1 AS x FROM pub_fp_deny WHERE fp = ?1
       UNION ALL
       SELECT 1 FROM pub_versions v JOIN pub_listings l ON l.pid = v.pid
        WHERE v.fp = ?1 AND l.pid <> ?3
          AND (l.state IN ('removed','quarantined') OR (l.state = 'unpublished' AND l.purge_after > ?2))
       LIMIT 1`,
      fp,
      now,
      exceptPid,
    ));
  }

  private async sameOrConflict(sub: string, existing: Row, hash: string) {
    const cur = await this.one<{ content_hash: string }>(
      "SELECT content_hash FROM pub_versions WHERE pid = ? AND ver = ?",
      existing.pid,
      existing.cur_ver,
    );
    if (cur?.content_hash !== hash) return fail("CONFLICT");
    const row = await this.mineRow(sub, existing.pid);
    return row ? ok({ item: mineItem(row), created: false }) : fail("NOT_FOUND");
  }

  async newVersion(
    sub: string,
    pid: string,
    b: { rev: number; hash: string },
  ): Promise<Outcome<{ item: ReturnType<typeof mineItem>; created: boolean }>> {
    if (!sub) throw new Error("empty sub");
    const l = await this.mineRow(sub, pid);
    if (!l || l.state === "gone" || l.state === "erased") return fail("NOT_FOUND");
    if (l.state !== "live" || l.cur_ver === null) return fail("CONFLICT");
    const now = this.d.now();
    const src = await this.source(sub, l.src_uid, b.rev, b.hash);
    if (!src.ok) return src;
    const snap = src.value;
    const cur = await this.one<{ content_hash: string }>(
      "SELECT content_hash FROM pub_versions WHERE pid = ? AND ver = ?",
      pid,
      l.cur_ver,
    );
    if (cur?.content_hash === snap.hash) return ok({ item: mineItem(l), created: false });
    if (await this.blockedFp(snap.fp, now, pid)) return fail("CONFLICT", { contact: CONTACT });
    if (
      await this.one(
        "SELECT 1 AS x FROM pub_versions WHERE pid = ? AND state IN ('copying','failed')",
        pid,
      )
    )
      return fail("RETRY_LATER");
    const ver = l.cur_ver + 1;
    const bytes = new TextEncoder().encode(snap.text).length;
    const base = [sub, pid, now, dayOf(now), bytes, await this.d.erasure.lookup(sub)];
    const newRow = `EXISTS (SELECT 1 FROM pub_versions WHERE pid = ?2 AND ver = ${ver})`;
    const g = `${GUARD(false)} AND EXISTS (SELECT 1 FROM pub_listings WHERE pid = ?2 AND publisher_sub = ?1 AND state = 'live' AND cur_ver = ${l.cur_ver})`;
    const res = await this.d.d1.batch([
      this.dayStatement(now),
      this.s(
        `INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at, fp)
         SELECT ?2, ${ver}, ?7, ?8, ?9, '[]', ?5, 'ready', ?3, ?10 WHERE ${g}`,
        ...base,
        b.rev,
        snap.hash,
        snap.text,
        snap.fp,
      ),
      this.s(
        `UPDATE pub_versions SET state = 'retired' WHERE pid = ?2 AND ver = ${l.cur_ver} AND ${newRow}`,
        ...base,
      ),
      this.s(
        `UPDATE pub_listings SET cur_ver = ${ver}, theme_count = ?7, question_count = ?8, themes = ?9, updated_at = ?3
         WHERE pid = ?2 AND state = 'live' AND cur_ver = ${l.cur_ver} AND ${newRow}`,
        ...base,
        snap.themes.length,
        snap.questions,
        JSON.stringify(snap.themes),
      ),
      this.s(`DELETE FROM pub_terms WHERE pid = ?2 AND ${newRow}`, ...base),
      ...this.termStatements(
        pid,
        { title: l.title, description: l.description, themes: snap.themes },
        "EXISTS (SELECT 1 FROM pub_versions WHERE pid = ? AND ver = ?)",
        [pid, ver],
      ),
      this.s(
        `UPDATE pub_publishers SET
           publishes_today = CASE WHEN day = ?4 THEN publishes_today + 1 ELSE 1 END,
           opens_today = CASE WHEN day = ?4 THEN opens_today ELSE 0 END,
           reports_today = CASE WHEN day = ?4 THEN reports_today ELSE 0 END,
           day = ?4, doc_bytes = doc_bytes + ?5 WHERE sub = ?1 AND ${newRow}`,
        ...base,
      ),
      this.s(
        `UPDATE state SET v = CAST(CAST(v AS INTEGER) + ?5 AS TEXT) WHERE k = 'pub_doc_bytes' AND ${newRow}`,
        ...base,
      ),
      this.s(
        `UPDATE state SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) WHERE k = 'pub_publishes_day' AND ${newRow}`,
        ...base,
      ),
    ]);
    // [0] day upsert, [1] new version insert.
    if ((res[1]?.meta.changes ?? 0) === 0) return this.whyRefused(sub, now);
    const made = await this.mineRow(sub, pid);
    return made ? ok({ item: mineItem(made), created: true }) : fail("NOT_FOUND");
  }

  async patch(
    sub: string,
    pid: string,
    p: Partial<{
      title: string | undefined;
      description: string | undefined;
      category: string | undefined;
      language: string | undefined;
      visibility: "public" | "unlisted" | undefined;
      credit: string | null | undefined;
    }> & { metaVer: number },
  ) {
    const l = await this.mineRow(sub, pid);
    if (!l || l.state === "gone" || l.state === "erased") return fail("NOT_FOUND");
    const item = mineItem(l);
    if (l.state !== "live") return fail("CONFLICT", { item });
    if (l.meta_ver !== p.metaVer) return fail("CONFLICT", { item });
    const now = this.d.now();
    const next = {
      title: p.title !== undefined ? cleanText(p.title) || l.title : l.title,
      description: p.description !== undefined ? cleanText(p.description, true) : l.description,
      category: p.category ?? l.category,
      language: p.language ?? l.language,
      visibility: p.visibility ?? l.visibility,
      credit: p.credit !== undefined ? cleanText(p.credit ?? "") || null : l.credit,
    };
    const themes = JSON.parse(l.themes) as { name: string; questions: number }[];
    const mv = l.meta_ver + 1;
    const landed =
      "EXISTS (SELECT 1 FROM pub_listings WHERE pid = ? AND state = 'live' AND meta_ver = ? AND updated_at = ?)";
    const day = dayOf(now);
    const res = await this.d.d1.batch([
      this.s(
        `UPDATE pub_listings SET title = ?, description = ?, category = ?, language = ?, visibility = ?, credit = ?,
           meta_ver = meta_ver + 1, updated_at = ?
         WHERE pid = ? AND publisher_sub = ? AND state = 'live' AND meta_ver = ?
           AND NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?)))
           AND COALESCE((SELECT CASE WHEN day = ? THEN publishes_today ELSE 0 END FROM pub_publishers WHERE sub = ?), 0) < ${L.publishesPerDay}`,
        next.title,
        next.description,
        next.category,
        next.language,
        next.visibility,
        next.credit,
        now,
        pid,
        sub,
        l.meta_ver,
        await this.d.erasure.lookup(sub),
        day,
        sub,
      ),
      this.s(`DELETE FROM pub_terms WHERE pid = ? AND ${landed}`, pid, pid, mv, now),
      ...this.termStatements(pid, { ...next, themes }, landed, [pid, mv, now]),
      this.s(
        `UPDATE pub_publishers SET publishes_today = CASE WHEN day = ? THEN publishes_today + 1 ELSE 1 END,
           opens_today = CASE WHEN day = ? THEN opens_today ELSE 0 END, reports_today = CASE WHEN day = ? THEN reports_today ELSE 0 END, day = ?
         WHERE sub = ? AND ${landed}`,
        day,
        day,
        day,
        day,
        sub,
        pid,
        mv,
        now,
      ),
    ]);
    if ((res[0]?.meta.changes ?? 0) === 0) {
      const again = await this.mineRow(sub, pid);
      return fail(
        again && again.meta_ver === l.meta_ver ? "RATE_LIMITED" : "CONFLICT",
        again ? { item: mineItem(again) } : {},
      );
    }
    const made = await this.mineRow(sub, pid);
    return made ? ok({ item: mineItem(made) }) : fail("NOT_FOUND");
  }

  async mine(sub: string) {
    if (!sub) throw new Error("empty sub");
    const rows = await this.many<Row>(
      `SELECT l.*, (SELECT src_rev FROM pub_versions v WHERE v.pid = l.pid AND v.ver = l.cur_ver) AS src_rev
       FROM pub_listings l WHERE l.publisher_sub = ? AND l.state NOT IN ('gone','erased') ORDER BY l.created_at DESC LIMIT 100`,
      sub,
    );
    return rows.map(mineItem);
  }

  async me(sub: string) {
    const [role, p] = await Promise.all([
      this.one<{ role: "moderator" | "admin" }>("SELECT role FROM pub_roles WHERE sub = ?", sub),
      this.one<{
        day: number;
        publishes_today: number;
        opens_today: number;
        reports_today: number;
        live_count: number;
        doc_bytes: number;
        banned_until: number | null;
      }>("SELECT * FROM pub_publishers WHERE sub = ?", sub),
    ]);
    const today = p?.day === dayOf(this.d.now());
    return {
      role: role?.role ?? "user",
      bannedUntil: p?.banned_until ?? null,
      usage: {
        publishesToday: today ? (p?.publishes_today ?? 0) : 0,
        reportsToday: today ? (p?.reports_today ?? 0) : 0,
        live: p?.live_count ?? 0,
        docBytes: p?.doc_bytes ?? 0,
      },
      limits: {
        publishesPerDay: L.publishesPerDay,
        reportsPerDay: L.reportsPerDay,
        live: L.livePublications,
        docBytes: L.publisherDocBytes,
      },
      contact: CONTACT,
    };
  }

  async role(sub: string): Promise<"moderator" | "admin" | null> {
    return (
      (
        await this.one<{ role: "moderator" | "admin" }>(
          "SELECT role FROM pub_roles WHERE sub = ?",
          sub,
        )
      )?.role ?? null
    );
  }

  async appeal(sub: string, pid: string, text: string): Promise<Outcome<true>> {
    const l = await this.mineRow(sub, pid);
    if (!l) return fail("NOT_FOUND");
    const r = await this.s(
      `UPDATE pub_listings SET appeal = ?, appeal_at = ?, updated_at = updated_at
       WHERE pid = ? AND publisher_sub = ? AND state IN ('removed','quarantined','review') AND appeal IS NULL AND appeal_at IS NULL`,
      cleanText(text, true),
      this.d.now(),
      pid,
      sub,
    ).run();
    return r.meta.changes === 1 ? ok(true) : fail("CONFLICT");
  }

  /** Publisher unpublish. Idempotent; an `unpublished` row with open reports or a hold keeps its content 30 d. */
  async unpublish(
    sub: string,
    pid: string,
  ): Promise<Outcome<{ item: ReturnType<typeof mineItem> }>> {
    const l = await this.mineRow(sub, pid);
    if (!l || l.state === "gone" || l.state === "erased") return fail("NOT_FOUND");
    if (l.state === "unpublished") return ok({ item: mineItem(l) });
    if (l.state === "removed") return fail("CONFLICT", { item: mineItem(l) });
    // Unpublishing never escapes moderation: reports, a hold, or a moderator state keep the content 30 d.
    const keep =
      l.open_reports > 0 || l.hold === 1 || l.state === "review" || l.state === "quarantined";
    const now = this.d.now();
    const t = await this.transition(pid, {
      from: ["pending", "review", "live", "quarantined"],
      to: "unpublished",
      action: "unpublish",
      purgeAfter: keep ? now + L.unpublishedKeepMs : now,
    });
    if (t !== "ok" && t !== "conflict") return fail("RETRY_LATER");
    const after = await this.mineRow(sub, pid);
    return after ? ok({ item: mineItem(after) }) : fail("NOT_FOUND");
  }

  // ---- state machine ------------------------------------------------------------------------------

  /**
   * ONE place that changes `pub_listings.state`. Order: CAS check, ledger put (write-ahead), one
   * guarded batch (state, live_count, terms, extras). `pub_terms` rows exist iff state='live' AND
   * visibility='public': the delete runs on every transition and the inserts are SQL-guarded by that
   * very predicate, so no ordering of statements can break the invariant.
   */
  async transition(
    pid: string,
    o: {
      from: State[];
      to: State;
      action: string;
      reason?: string | null;
      purgeAfter?: number | null;
      hold?: 0 | 1 | undefined;
      /** `false`: the caller wrote one shared ledger entry (ban / wipe) or this is a replay. */
      ledger?: boolean;
      at?: number;
      /** Statements applied only when this transition landed; `sql` must already contain WHERE. */
      extra?: (at: number) => { sql: string; vals: unknown[] }[];
      force?: boolean;
    },
  ): Promise<"ok" | "conflict" | "ledger" | "missing"> {
    const row = await this.byPid(pid);
    if (!row) return "missing";
    if (!o.force && !o.from.includes(row.state)) return "conflict";
    const at = o.at ?? this.d.now();
    const target: LedgerTarget | null =
      o.to === "live" ||
      o.to === "review" ||
      o.to === "quarantined" ||
      o.to === "removed" ||
      o.to === "unpublished"
        ? o.to
        : null;
    let key: string | null = null;
    if ((o.ledger ?? true) && target && this.d.blob) {
      try {
        const entry: LedgerEntry = {
          action: o.action,
          at,
          to: target,
          pids: [pid],
          // The ALLOWED from-set, not just today's state: after a restore the row may be in any of them,
          // and a takedown must still be replayed (N5).
          from: o.from,
          base: { [pid]: row.updated_at },
          pa: o.purgeAfter ?? null,
          hold: o.hold ?? (row.hold as 0 | 1),
        };
        key = await putLedger(this.d.blob, entry, this.d.randomHex(4));
      } catch {
        return "ledger";
      }
    }
    const hold = o.hold ?? row.hold;
    const purge =
      o.to === "live" || o.to === "review" || o.to === "quarantined"
        ? null
        : (o.purgeAfter ?? row.purge_after);
    const delta = (o.to === "live" ? 1 : 0) - (row.state === "live" ? 1 : 0);
    const landed =
      "EXISTS (SELECT 1 FROM pub_listings WHERE pid = ? AND state = ? AND updated_at = ?)";
    const lv = [pid, o.to, at];
    const themes = JSON.parse(row.themes) as { name: string }[];
    const sub = row.publisher_sub;
    const statements: D1Stmt[] = [
      this.s(
        `UPDATE pub_listings SET state = ?, reason = COALESCE(?, reason), purge_after = ?, hold = ?, prev_state = ?, updated_at = ?
         WHERE pid = ? AND state = ? AND updated_at = ?
           AND (? = 0 OR COALESCE((SELECT live_count FROM pub_publishers WHERE sub = ?), 0) < ${L.livePublications})`,
        o.to,
        o.reason ?? null,
        purge,
        hold,
        o.to === "removed" && row.state !== "removed" ? row.state : row.prev_state,
        at,
        pid,
        row.state,
        row.updated_at,
        // Returning to live counts against the publisher's live cap like a publish does (N1).
        !o.force && o.to === "live" && row.state !== "live" && sub ? 1 : 0,
        sub,
      ),
      ...(delta !== 0 && sub
        ? [
            this.s(
              `UPDATE pub_publishers SET live_count = MAX(0, live_count + ?) WHERE sub = ? AND ${landed}`,
              delta,
              sub,
              ...lv,
            ),
          ]
        : []),
      this.s(`DELETE FROM pub_terms WHERE pid = ? AND ${landed}`, pid, ...lv),
      ...(o.to === "live" && row.visibility === "public"
        ? listingTerms(
            row.title,
            themes.map((t) => t.name),
            row.description,
          ).map((t) =>
            this.s(
              `INSERT OR IGNORE INTO pub_terms (term, pid) SELECT ?, ? WHERE ${landed}
               AND EXISTS (SELECT 1 FROM pub_listings WHERE pid = ? AND visibility = 'public')`,
              t,
              pid,
              ...lv,
              pid,
            ),
          )
        : []),
      ...(o.extra?.(at) ?? []).map((e) => this.s(`${e.sql} AND ${landed}`, ...e.vals, ...lv)),
    ];
    const res = await this.d.d1.batch(statements);
    if ((res[0]?.meta.changes ?? 0) === 0) {
      if (key && this.d.blob) {
        try {
          await this.d.blob.delete([key]); // the write-ahead entry describes something that did not happen
        } catch {
          // RISK: the entry stays behind. Replay applies it only while the row is still in the entry's
          // from-set AND unchanged since `base`, so it is inert for a row that moved on, but a restore to
          // a state that satisfies both could apply an action that never happened. Rare (R2 delete failing
          // right after a lost CAS); not tombstoned because a failed delete means a failed overwrite too.
        }
      }
      return "conflict";
    }
    return "ok";
  }

  // ---- reports ------------------------------------------------------------------------------------

  async report(
    sub: string,
    pid: string,
    b: { category: (typeof REPORT_CATEGORIES)[number]; ver: number; detail: string },
  ): Promise<Outcome<{ id: string; created: boolean }>> {
    if (!sub) throw new Error("empty sub");
    const detail = cleanText(b.detail, true);
    if (b.category === "copyright" && detail.length < 10) return fail("BAD_REQUEST");
    const v = await this.visible(pid);
    if (!v.ok) return v;
    const kh = await this.d.khOf(sub);
    const existing = await this.one<{ id: string }>(
      "SELECT id FROM pub_reports WHERE pid = ? AND reporter_kh = ? AND status = 'open'",
      pid,
      kh,
    );
    if (existing) return ok({ id: existing.id, created: false });
    const now = this.d.now();
    const day = dayOf(now);
    const dismissed = await this.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM pub_reports WHERE reporter_kh = ? AND status = 'dismissed'",
      kh,
    );
    // Reporter weight (still recorded when 0): repeatedly dismissed reporters, and young accounts, are limited.
    const born = (await this.d.accountCreatedAt?.(sub)) ?? (await this.firstLibraryUse(sub));
    const young = !born || now - born < L.reporterMinAgeMs;
    const base = REPORT_WEIGHT[b.category];
    const weight =
      (dismissed?.n ?? 0) >= 3 ? 0 : young ? Math.min(base, L.youngReporterWeightCap) : base;
    const id = `r_${this.d.randomHex(16)}`;
    const exists = "EXISTS (SELECT 1 FROM pub_reports WHERE id = ?)";
    const erased = await this.d.erasure.lookup(sub);
    try {
      const res = await this.d.d1.batch([
        this.s(
          `INSERT OR IGNORE INTO pub_publishers (sub, created_at, day) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?)))`,
          sub,
          now,
          day,
          erased,
        ),
        this.s(
          `INSERT INTO pub_reports (id, pid, ver, reporter_kh, category, detail, weight, status, created_at)
           SELECT ?, ?, ?, ?, ?, ?,
             -- per-day cap on serious weighted reports, counted INSIDE the statement so parallel reports serialise (m6)
             CASE WHEN ? >= ${L.heavyReportWeight} AND (SELECT COUNT(*) FROM pub_reports WHERE reporter_kh = ?
               AND weight >= ${L.heavyReportWeight} AND created_at >= ?) >= ${L.reviewMovesPerReporterDay} THEN 0 ELSE ? END,
             'open', ? WHERE
             NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?)))
             AND COALESCE((SELECT CASE WHEN day = ? THEN reports_today ELSE 0 END FROM pub_publishers WHERE sub = ?), ${L.reportsPerDay}) < ${L.reportsPerDay}
             AND EXISTS (SELECT 1 FROM pub_listings WHERE pid = ? AND state = 'live')`,
          id,
          pid,
          b.ver,
          kh,
          b.category,
          detail,
          weight,
          kh,
          now - 86_400_000,
          weight,
          now,
          erased,
          day,
          sub,
          pid,
        ),
        this.s(
          `UPDATE pub_listings SET open_reports = open_reports + 1,
             report_weight = report_weight + (SELECT weight FROM pub_reports WHERE id = ?) WHERE pid = ? AND ${exists}`,
          id,
          pid,
          id,
        ),
        this.s(
          `UPDATE pub_publishers SET reports_today = CASE WHEN day = ? THEN reports_today + 1 ELSE 1 END,
             publishes_today = CASE WHEN day = ? THEN publishes_today ELSE 0 END, opens_today = CASE WHEN day = ? THEN opens_today ELSE 0 END,
             day = ? WHERE sub = ? AND ${exists}`,
          day,
          day,
          day,
          day,
          sub,
          id,
        ),
      ]);
      if ((res[1]?.meta.changes ?? 0) === 0) return fail("RATE_LIMITED");
    } catch {
      const raced = await this.one<{ id: string }>(
        "SELECT id FROM pub_reports WHERE pid = ? AND reporter_kh = ? AND status = 'open'",
        pid,
        kh,
      );
      if (raced) return ok({ id: raced.id, created: false });
      throw new Error("report failed");
    }
    // Weighted: only enough weight moves a listing out of public view, never a raw report count.
    const after = await this.byPid(pid);
    if (after && after.state === "live" && after.report_weight >= L.reviewWeight)
      await this.moveToReview(pid, kh);
    return ok({ id, created: true });
  }

  /**
   * STOPGAP `first_library_use`: the earliest trace of this subject in the library (account row or first
   * publisher/reporter row). It under-states the age of an old account on its first report, which only ever
   * errs towards the cap; `PubDeps.accountCreatedAt` replaces it once Auth can vouch for the real age.
   */
  private async firstLibraryUse(sub: string): Promise<number | null> {
    return (
      (
        await this.one<{ t: number | null }>(
          `SELECT MIN(t) AS t FROM (SELECT created_at AS t FROM accounts WHERE sub = ?
             UNION ALL SELECT created_at FROM pub_publishers WHERE sub = ?) x`,
          sub,
          sub,
        )
      )?.t ?? null
    );
  }

  /** Weight reached the threshold: hide pending a moderator and leave an owner alert (log row + counter). */
  async moveToReview(pid: string, actorKh: string): Promise<void> {
    const o = {
      from: ["live" as State],
      to: "review" as State,
      action: "auto_review",
      reason: "reports_threshold",
      extra: (at: number) => [
        {
          sql: `INSERT INTO pub_mod_log (id, pid, action, reason, ref, actor_kh, at) SELECT ?, ?, 'auto_review', 'reports_threshold', NULL, ?, ? WHERE 1 = 1`,
          vals: [`m_${this.d.randomHex(12)}`, pid, actorKh, at],
        },
        {
          sql: "INSERT OR IGNORE INTO state (k, v) SELECT 'pub_review_moved', '0' WHERE 1 = 1",
          vals: [],
        },
        {
          sql: "UPDATE state SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) WHERE k = 'pub_review_moved'",
          vals: [],
        },
      ],
    };
    // Hiding must not depend on R2: a failed ledger put retries without the ledger (replay is only a restore aid).
    if ((await this.transition(pid, o)) === "ledger")
      await this.transition(pid, { ...o, ledger: false });
  }

  // ---- moderation ---------------------------------------------------------------------------------

  /**
   * Priority order (Addendum 8): category severity first (the heaviest open category by its BASE weight, so a
   * sexual_minors or illegal report from a new or capped account still leads), then the weight actually
   * counted, then age (oldest first). Sorted in SQL so the 200-row page is the top of the order.
   */
  async queue() {
    const rows = await this.many<Row>(
      `SELECT * FROM pub_listings WHERE state NOT IN ('gone','erased')
         AND (open_reports > 0 OR state = 'review' OR (appeal IS NOT NULL AND state IN ('removed','quarantined')))
       ORDER BY ${SEVERITY_SQL} DESC, report_weight DESC, updated_at LIMIT 200`,
    );
    const pids = JSON.stringify(rows.map((r) => r.pid));
    const reps = await this.many<{ pid: string; category: string; n: number; oldest: number }>(
      `SELECT pid, category, COUNT(*) AS n, MIN(created_at) AS oldest FROM pub_reports
       WHERE status = 'open' AND pid IN (SELECT value FROM json_each(?)) GROUP BY pid, category`,
      pids,
    );
    const items = rows.map((r) => {
      const mine = reps.filter((x) => x.pid === r.pid);
      return {
        pid: r.pid,
        state: r.state,
        title: r.title,
        reportWeight: r.report_weight,
        reports: mine.map((x) => ({ category: x.category, count: x.n })),
        oldestAt: Math.min(r.updated_at, ...mine.map((x) => x.oldest)),
        appealed: r.appeal !== null,
      };
    });
    const severity = (x: (typeof items)[number]) =>
      Math.max(
        0,
        ...x.reports.map((c) => REPORT_WEIGHT[c.category as keyof typeof REPORT_WEIGHT] ?? 0),
      );
    // shortcut: one page of at most 50; a cursor is not needed at this scale.
    return {
      items: items
        .map((x) => ({ ...x, severity: severity(x) }))
        .toSorted(
          (a, b) =>
            b.severity - a.severity || b.reportWeight - a.reportWeight || a.oldestAt - b.oldestAt,
        )
        .slice(0, 50),
      next: null,
    };
  }

  async caseView(pid: string) {
    const r = await this.byPid(pid);
    if (!r || r.state === "gone") return fail("NOT_FOUND");
    const [versions, reports, log] = await Promise.all([
      this.many(
        "SELECT ver, src_rev AS srcRev, content_hash AS hash, bytes, state, created_at AS createdAt FROM pub_versions WHERE pid = ? ORDER BY ver",
        pid,
      ),
      this.many(
        "SELECT id, category, detail, created_at AS createdAt, status FROM pub_reports WHERE pid = ? ORDER BY created_at",
        pid,
      ),
      this.many("SELECT action, reason, ref, at FROM pub_mod_log WHERE pid = ? ORDER BY at", pid),
    ]);
    return ok({
      listing: {
        ...preview(r),
        state: r.state,
        hold: r.hold === 1,
        reason: r.reason,
        purgeAfter: r.purge_after,
        openReports: r.open_reports,
        reportWeight: r.report_weight,
      },
      versions,
      reports,
      appeal: r.appeal,
      log,
    });
  }

  async modDoc(pid: string, ver: number | null) {
    const r = await this.byPid(pid);
    if (!r) return fail("NOT_FOUND");
    const v = await this.one<{ doc: string }>(
      "SELECT doc FROM pub_versions WHERE pid = ? AND ver = ?",
      pid,
      ver ?? r.cur_ver,
    );
    return v ? ok({ doc: JSON.parse(v.doc) as unknown }) : fail("NOT_FOUND");
  }

  /** `actor` is the moderator's sub; it never leaves this method except as `actor_kh` in the log. */
  async act(
    actor: { sub: string; role: "moderator" | "admin" },
    pid: string,
    a: { action: string; reason: string; note?: string | undefined; ref?: string | undefined },
  ): Promise<Outcome<{ state: State }>> {
    const r = await this.byPid(pid);
    if (!r || r.state === "gone" || r.state === "erased") return fail("NOT_FOUND");
    if (r.publisher_sub === actor.sub) return fail("FORBIDDEN");
    const adminOnly = ["hold", "release", "ban_publisher", "unban_publisher"];
    if (adminOnly.includes(a.action) && actor.role !== "admin") return fail("FORBIDDEN");
    const now = this.d.now();
    const actorKh = await this.d.khOf(actor.sub);
    const log = (at: number) => ({
      sql: `INSERT INTO pub_mod_log (id, pid, action, reason, ref, actor_kh, at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE 1 = 1`,
      vals: [`m_${this.d.randomHex(12)}`, pid, a.action, a.reason, a.ref ?? null, actorKh, at],
    });
    const closeReports = (status: "dismissed" | "actioned") => (at: number) => [
      log(at),
      {
        sql: `UPDATE pub_reports SET status = ?, closed_at = ? WHERE pid = ? AND status = 'open'`,
        vals: [status, at, pid],
      },
      {
        sql: `UPDATE pub_listings SET open_reports = 0, report_weight = 0 WHERE pid = ?`,
        vals: [pid],
      },
    ];
    // A ruling that ends the case (back to public view, or a fresh takedown) also ends its appeal.
    const clearAppeal = {
      sql: "UPDATE pub_listings SET appeal = NULL, appeal_at = NULL WHERE pid = ?",
      vals: [pid],
    };
    let t: Awaited<ReturnType<PublicLibrary["transition"]>> | "invalid" = "invalid";
    switch (a.action) {
      case "dismiss":
      case "restore": {
        // Dismissed reports lower the reporters' future weight; nothing else about the listing changes.
        const to: State = a.action === "restore" || r.state === "review" ? "live" : r.state;
        const okFrom =
          a.action === "dismiss"
            ? ["live", "review", "quarantined", "unpublished"]
            : ["live", "review", "quarantined"];
        if (!okFrom.includes(r.state)) return fail("CONFLICT");
        t = await this.transition(pid, {
          from: okFrom as State[],
          to,
          action: a.action,
          reason: a.reason,
          // A withdrawn listing stays withdrawn: dismissing its reports ends the moderation hold on content (m2).
          ...(r.state === "unpublished" ? { purgeAfter: now } : {}),
          extra: (at) => [
            ...closeReports("dismissed")(at),
            ...(a.action === "restore" || r.state === "review" ? [clearAppeal] : []),
          ],
        });
        break;
      }
      case "quarantine":
        t = await this.transition(pid, {
          from: ["live", "review"],
          to: "quarantined",
          action: a.action,
          reason: a.reason,
          extra: (at) => [log(at)],
        });
        break;
      case "takedown": {
        const cut = now - 365 * 86_400_000;
        t = await this.transition(pid, {
          from: ["live", "review", "quarantined", "unpublished"],
          to: "removed",
          action: a.action,
          reason: a.reason,
          purgeAfter: now + L.appealWindowMs,
          extra: (at) => [
            ...closeReports("actioned")(at),
            clearAppeal,
            {
              // A strike is a record for the human moderator; there is no automatic ban (Addendum 7).
              sql: `UPDATE pub_publishers SET strikes = CASE WHEN last_strike_at IS NULL OR last_strike_at < ? THEN 1 ELSE strikes + 1 END, last_strike_at = ?
                    WHERE sub = (SELECT publisher_sub FROM pub_listings WHERE pid = ?)`,
              vals: [cut, at, pid],
            },
          ],
        });
        break;
      }
      case "reinstate":
        if (r.hold === 1 || (r.purge_after !== null && r.purge_after <= now))
          return fail("CONFLICT");
        // Back to what it was before the takedown; a publisher-withdrawn listing never becomes public (N1).
        t = await this.transition(pid, {
          from: ["removed"],
          to: (["live", "review", "quarantined", "unpublished"].includes(r.prev_state ?? "")
            ? r.prev_state
            : "live") as State,
          ...(r.prev_state === "unpublished"
            ? { purgeAfter: r.open_reports > 0 ? now + L.unpublishedKeepMs : now }
            : {}),
          action: a.action,
          reason: a.reason,
          extra: (at) => [log(at), clearAppeal],
        });
        break;
      case "hold":
        t = await this.transition(pid, {
          from: ["removed"],
          to: "removed",
          action: a.action,
          reason: a.reason,
          hold: 1,
          purgeAfter: now + L.holdMs,
          extra: (at) => [log(at)],
        });
        break;
      case "release":
        if (r.hold !== 1) return fail("CONFLICT");
        t = await this.transition(pid, {
          from: ["removed"],
          to: "removed",
          action: a.action,
          reason: a.reason,
          hold: 0,
          purgeAfter: now + L.appealWindowMs,
          extra: (at) => [log(at)],
        });
        break;
      case "deny_content": {
        // Denylist the content fingerprint of this listing's current version (hash only, no content kept).
        const v = await this.one<{ fp: string }>(
          "SELECT fp FROM pub_versions WHERE pid = ? AND fp <> '' ORDER BY ver DESC LIMIT 1",
          pid,
        );
        if (!v) return fail("NOT_FOUND");
        const entry = log(now);
        await this.d.d1.batch([
          this.s(
            "INSERT OR IGNORE INTO pub_fp_deny (fp, pid, kind, at) VALUES (?, ?, 'deny', ?)",
            v.fp,
            pid,
            now,
          ),
          this.s(entry.sql, ...entry.vals),
        ]);
        return ok({ state: r.state });
      }
      case "uphold": {
        // Decline an appeal: the content is kept one more retention period, then purged (Addendum 8).
        if (r.state !== "removed" || r.appeal === null) return fail("CONFLICT");
        t = await this.transition(pid, {
          from: ["removed"],
          to: "removed",
          action: a.action,
          reason: a.reason,
          purgeAfter: now + L.appealWindowMs,
          extra: (at) => [
            log(at),
            // appeal_at stays: one appeal per takedown, so a decline cannot be turned into an endless hold.
            { sql: "UPDATE pub_listings SET appeal = NULL WHERE pid = ?", vals: [pid] },
          ],
        });
        break;
      }
      case "ban_publisher":
        return this.ban(actor, r, a, true);
      case "unban_publisher":
        return this.ban(actor, r, a, false);
    }
    if (t === "ledger") return fail("RETRY_LATER");
    if (t === "conflict" || t === "invalid") return fail("CONFLICT");
    return ok({ state: (await this.byPid(pid))?.state ?? r.state });
  }

  private async ban(
    actor: { sub: string },
    r: Row,
    a: { action: string; reason: string; ref?: string | undefined },
    on: boolean,
  ): Promise<Outcome<{ state: State }>> {
    const sub = r.publisher_sub;
    if (!sub) return fail("CONFLICT");
    const now = this.d.now();
    const actorKh = await this.d.khOf(actor.sub);
    const until = on ? now + 365 * 86_400_000 : null;
    const seen = new Set<string>();
    // Pages of 49 (+ the anchor = at most 50 pids per ledger entry) until no live/review row is left (N2).
    // The ban itself rides in every entry, anchored on its first pid (no sub): a restore replay keeps it (M5).
    for (let first = true; ; first = false) {
      const rows = on
        ? (
            await this.many<{ pid: string; updated_at: number }>(
              "SELECT pid, updated_at FROM pub_listings WHERE publisher_sub = ? AND state IN ('live','review') ORDER BY pid LIMIT 49",
              sub,
            )
          ).filter((x) => !seen.has(x.pid))
        : [];
      if (!first && rows.length === 0) break;
      const pids = first
        ? [r.pid, ...rows.map((x) => x.pid).filter((p) => p !== r.pid)]
        : rows.map((x) => x.pid);
      if (this.d.blob) {
        try {
          await putLedger(
            this.d.blob,
            {
              action: a.action,
              at: now,
              to: on ? "quarantined" : null,
              pids,
              from: ["live", "review"],
              base: Object.fromEntries([
                ...(first ? [[r.pid, r.updated_at]] : []),
                ...rows.map((x) => [x.pid, x.updated_at]),
              ]),
              ban: { until },
            },
            this.d.randomHex(4),
          );
        } catch {
          return fail("RETRY_LATER");
        }
      }
      if (first)
        await this.d.d1.batch([
          this.s(
            `INSERT OR IGNORE INTO pub_publishers (sub, created_at, day) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?)))`,
            sub,
            now,
            dayOf(now),
            await this.d.erasure.lookup(sub),
          ),
          this.s(
            "UPDATE pub_publishers SET banned_until = ?, ban_at = ? WHERE sub = ?",
            until,
            now,
            sub,
          ),
          this.s(
            "INSERT INTO pub_mod_log (id, pid, action, reason, ref, actor_kh, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            `m_${this.d.randomHex(12)}`,
            r.pid,
            a.action,
            a.reason,
            a.ref ?? null,
            actorKh,
            now,
          ),
        ]);
      for (const x of rows) {
        seen.add(x.pid);
        await this.transition(x.pid, {
          from: ["live", "review"],
          to: "quarantined",
          action: a.action,
          reason: a.reason,
          ledger: false,
          at: now,
        });
      }
      if (!on || rows.length < 49) break;
    }
    return ok({ state: (await this.byPid(r.pid))?.state ?? r.state });
  }

  /** Cron/restore replay (design 7): newer D1 state always wins; a purged listing is never resurrected. */
  async applyLedger(e: LedgerEntry): Promise<void> {
    const anchor = e.pids[0];
    if (e.ban && anchor) {
      await this.s(
        `UPDATE pub_publishers SET banned_until = ?, ban_at = ? WHERE COALESCE(ban_at, 0) < ? AND sub <> ''
           AND sub = (SELECT publisher_sub FROM pub_listings WHERE pid = ?)`,
        e.ban.until,
        e.at,
        e.at,
        anchor,
      ).run();
    }
    if (e.to === null) return;
    for (const pid of e.pids) {
      const row = await this.byPid(pid);
      if (!row || row.state === "gone" || row.state === "erased" || e.at <= row.updated_at)
        continue;
      // I3: only from the state the entry was written for, and only if nobody changed the row since it
      // was read; a leftover entry of a lost CAS can therefore never move a row that has moved on.
      if (!e.from.includes(row.state) || row.updated_at > (e.base[pid] ?? 0)) continue;
      if (e.to === "live" && row.state === "unpublished") continue;
      if (row.state === e.to && (e.hold ?? row.hold) === row.hold) continue;
      await this.transition(pid, {
        from: [],
        force: true,
        to: e.to,
        action: `replay:${e.action}`,
        purgeAfter: e.pa ?? null,
        hold: e.hold,
        ledger: false,
        at: e.at,
      });
    }
  }
}
