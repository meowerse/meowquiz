import type { D1Like, D1Stmt } from "./d1";
import type { Erasure } from "./erasure";
import { LIMITS, type ErrorCode } from "./protocol";

/**
 * The only dialect file (spec 2.13): every statement is keyed by `sub` first. `json_each` and
 * `batch` live here; the CAS `UPDATE ... WHERE rev=?` is portable. A Postgres store would
 * implement this same class surface and lock the `accounts` row first.
 */
export interface Head {
  uid: string;
  rev: number;
  hash: string | null;
  deleted: boolean;
  bytes: number;
  updatedAt: number;
  seq: number;
}
export interface Account {
  sub: string;
  gen: string;
  seq: number;
  day: number;
  commits_today: number;
  uploads_today: number;
  upload_bytes_today: number;
  quiz_count: number;
  doc_bytes: number;
  media_bytes: number;
  media_count: number;
  tomb_floor_seq: number;
}
export interface CommitArgs {
  sub: string;
  uid: string;
  baseRev: number;
  hash: string;
  doc: string;
  refs: string[];
  bytes: number;
  gen: string;
  now: number;
}
export type MutationResult =
  | { ok: true; head: Head }
  | {
      ok: false;
      code: ErrorCode;
      head?: Head;
      recent?: { rev: number; hash: string }[];
      missing?: string[];
    };

interface HeadRow {
  uid: string;
  rev: number;
  content_hash: string | null;
  seq: number;
  updated_at: number;
  deleted_at: number | null;
  bytes: number | null;
}

const HEAD_SELECT = `SELECT q.uid, q.rev, q.content_hash, q.seq, q.updated_at, q.deleted_at,
  (SELECT r.bytes FROM revisions r WHERE r.sub = q.sub AND r.uid = q.uid AND r.rev = q.rev) AS bytes
  FROM quizzes q`;

const toHead = (row: HeadRow): Head => ({
  uid: row.uid,
  rev: row.rev,
  hash: row.content_hash,
  deleted: row.deleted_at !== null,
  bytes: row.bytes ?? 0,
  updatedAt: row.updated_at,
  seq: row.seq,
});

/** Guards shared by every mutation's step 1 (?2 = sub, ?6 = gen, ?14 = the erasure lookup ids as JSON). */
const GUARDS = `EXISTS(SELECT 1 FROM accounts WHERE sub = ?2 AND gen = ?6)
  AND NOT EXISTS(SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?14)))
  AND NOT EXISTS(SELECT 1 FROM lifecycle_jobs WHERE sub = ?2 AND kind = 'wipe' AND phase <> 'done')`;

/**
 * A live room pin protects its media from GC (spec 4.5). Used at MARK (`media` is the updated
 * table, `?1` = now) and at CLAIM (`?4` = now), so a pin that races a claim wins.
 */
const NOT_PINNED = `NOT EXISTS(SELECT 1 FROM room_pins p WHERE p.sub = media.sub AND p.name = media.name AND p.until > ?1)`;
const NOT_PINNED_ROW = `NOT EXISTS(SELECT 1 FROM room_pins p WHERE p.sub = ?1 AND p.name = ?2 AND p.until > ?4)`;

export class LibraryStore {
  private readonly d1: D1Like;
  private readonly erasure: Erasure;
  constructor(d1: D1Like, erasure: Erasure) {
    this.d1 = d1;
    this.erasure = erasure;
  }

  /** Binds exactly the highest `?N` the SQL names (D1 must not see surplus parameters). */
  private stmt(sql: string, ...values: unknown[]): D1Stmt {
    const highest = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
    return this.d1.prepare(sql).bind(...(highest > 0 ? values.slice(0, highest) : values));
  }

  // Preserve legacy evidence before trimming history or tombstoning a quiz, in the same batch.
  private rememberMedia(sub: string, uid: string): D1Stmt {
    return this.stmt(
      `INSERT OR IGNORE INTO state (k,v) SELECT 'r2_used','1'
      WHERE EXISTS (SELECT 1 FROM revisions WHERE sub=?1 AND uid=?2 AND refs <> '[]')
         OR EXISTS (SELECT 1 FROM media_refs WHERE sub=?1 AND uid=?2)`,
      sub,
      uid,
    );
  }

  async account(sub: string): Promise<Account | null> {
    return this.stmt("SELECT * FROM accounts WHERE sub = ?", sub).first<Account>();
  }

  async ensureAccount(sub: string, gen: string, now: number): Promise<Account> {
    await this.stmt(
      "INSERT OR IGNORE INTO accounts (sub, gen, created_at) VALUES (?, ?, ?)",
      sub,
      gen,
      now,
    ).run();
    const row = await this.account(sub);
    if (!row) throw new Error("account row missing");
    return row;
  }

  async isErased(sub: string): Promise<boolean> {
    return (
      (await this.stmt(
        "SELECT 1 AS x FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?))",
        await this.erasure.lookup(sub),
      ).first()) !== null
    );
  }

  async wipeOpen(sub: string): Promise<boolean> {
    return (
      (await this.stmt(
        "SELECT 1 AS x FROM lifecycle_jobs WHERE sub = ? AND kind = 'wipe' AND phase <> 'done'",
        sub,
      ).first()) !== null
    );
  }

  async head(sub: string, uid: string): Promise<Head | null> {
    const row = await this.stmt(
      `${HEAD_SELECT} WHERE q.sub = ? AND q.uid = ?`,
      sub,
      uid,
    ).first<HeadRow>();
    return row ? toHead(row) : null;
  }

  /** Incremental page: heads (tombstones included) with seq > since, in seq order. */
  async changesSince(
    sub: string,
    since: number,
  ): Promise<{ heads: Head[]; more: boolean; seq: number }> {
    const [rows, acc] = await this.readBoth(
      this.stmt(
        `${HEAD_SELECT} WHERE q.sub = ? AND q.seq > ? ORDER BY q.seq LIMIT ?`,
        sub,
        since,
        LIMITS.page + 1,
      ),
      sub,
    );
    return {
      heads: (rows as HeadRow[]).slice(0, LIMITS.page).map(toHead),
      more: rows.length > LIMITS.page,
      seq: acc,
    };
  }

  /** Full scan page (R5): live heads by uid, no floor or rewind checks. */
  async liveAfter(
    sub: string,
    after: string,
  ): Promise<{ heads: Head[]; more: boolean; seq: number }> {
    const [rows, acc] = await this.readBoth(
      this.stmt(
        `${HEAD_SELECT} WHERE q.sub = ? AND q.deleted_at IS NULL AND q.uid > ? ORDER BY q.uid LIMIT ?`,
        sub,
        after,
        LIMITS.page + 1,
      ),
      sub,
    );
    return {
      heads: (rows as HeadRow[]).slice(0, LIMITS.page).map(toHead),
      more: rows.length > LIMITS.page,
      seq: acc,
    };
  }

  /** The account seq is read BEFORE the page: a commit in between is redelivered next pull, never skipped. */
  private async readBoth(page: D1Stmt, sub: string): Promise<[unknown[], number]> {
    const acc = await this.stmt("SELECT seq FROM accounts WHERE sub = ?", sub).first<{
      seq: number;
    }>();
    const { results } = await page.all();
    return [results, acc?.seq ?? 0];
  }

  async rotateGen(sub: string, gen: string): Promise<void> {
    await this.stmt("UPDATE accounts SET gen = ? WHERE sub = ?", gen, sub).run();
  }

  async revisionDoc(
    sub: string,
    uid: string,
    rev: number,
  ): Promise<{ doc: string; hash: string; refs: string[] } | null> {
    const row = await this.stmt(
      "SELECT doc, content_hash, refs FROM revisions WHERE sub = ? AND uid = ? AND rev = ?",
      sub,
      uid,
      rev,
    ).first<{ doc: string; content_hash: string; refs: string }>();
    return row
      ? { doc: row.doc, hash: row.content_hash, refs: JSON.parse(row.refs) as string[] }
      : null;
  }

  async revisions(
    sub: string,
    uid: string,
  ): Promise<{ rev: number; hash: string; bytes: number; createdAt: number }[]> {
    const { results } = await this.stmt(
      "SELECT rev, content_hash, bytes, created_at FROM revisions WHERE sub = ? AND uid = ? ORDER BY rev DESC",
      sub,
      uid,
    ).all<{ rev: number; content_hash: string; bytes: number; created_at: number }>();
    return results.map((r) => ({
      rev: r.rev,
      hash: r.content_hash,
      bytes: r.bytes,
      createdAt: r.created_at,
    }));
  }

  private async recent(sub: string, uid: string): Promise<{ rev: number; hash: string }[]> {
    return (await this.revisions(sub, uid))
      .slice(0, LIMITS.revisions)
      .map(({ rev, hash }) => ({ rev, hash }));
  }

  async missingRefs(sub: string, names: string[]): Promise<string[]> {
    if (names.length === 0) return [];
    const { results } = await this.stmt(
      "SELECT name FROM media WHERE sub = ? AND gc_at IS NULL AND name IN (SELECT value FROM json_each(?))",
      sub,
      JSON.stringify(names),
    ).all<{ name: string }>();
    const have = new Set(results.map((r) => r.name));
    return names.filter((name) => !have.has(name));
  }

  /** The commit batch (spec 2.5). Order matters: the guarded `accounts` UPDATE runs LAST. */
  async commit(a: CommitArgs, day: number): Promise<MutationResult> {
    const create = a.baseRev === 0;
    const next = a.baseRev + 1;
    const refs = JSON.stringify(a.refs);
    // ?1 hash ?2 sub ?3 now ?4 uid ?5 baseRev ?6 gen ?7 refs ?8 refCount ?9 next
    const refsOk = `(SELECT COUNT(*) FROM media WHERE sub = ?2 AND gc_at IS NULL AND name IN (SELECT value FROM json_each(?7))) = ?8`;
    const p = `EXISTS(SELECT 1 FROM quizzes WHERE sub = ?2 AND uid = ?4 AND rev = ?9 AND content_hash = ?1)`;
    const erased = await this.erasure.lookup(a.sub);
    const bind = (sql: string): D1Stmt =>
      this.stmt(
        sql,
        a.hash,
        a.sub,
        a.now,
        a.uid,
        a.baseRev,
        a.gen,
        refs,
        a.refs.length,
        next,
        null,
        null,
        null,
        null,
        erased,
      );
    const step1 = create
      ? `INSERT INTO quizzes (sub, uid, rev, content_hash, seq, updated_at, deleted_at)
         SELECT ?2, ?4, ?9, ?1, (SELECT seq + 1 FROM accounts WHERE sub = ?2), ?3, NULL
         WHERE ?5 = 0 AND NOT EXISTS(SELECT 1 FROM quizzes WHERE sub = ?2 AND uid = ?4) AND ${GUARDS} AND ${refsOk}`
      : `UPDATE quizzes SET rev = ?9, content_hash = ?1, seq = (SELECT seq + 1 FROM accounts WHERE sub = ?2),
           updated_at = ?3, deleted_at = NULL
         WHERE sub = ?2 AND uid = ?4 AND rev = ?5 AND deleted_at IS NULL AND ${GUARDS} AND ${refsOk}`;
    await this.d1.batch([
      this.rememberMedia(a.sub, a.uid),
      bind(step1),
      this.stmt(
        `INSERT OR IGNORE INTO revisions (sub, uid, rev, content_hash, doc, refs, bytes, created_at)
         SELECT ?2, ?4, ?9, ?1, ?10, ?7, ?11, ?3 WHERE ${p}`,
        a.hash,
        a.sub,
        a.now,
        a.uid,
        a.baseRev,
        a.gen,
        refs,
        a.refs.length,
        next,
        a.doc,
        a.bytes,
      ),
      bind(
        `INSERT OR IGNORE INTO media_refs (sub, uid, name) SELECT ?2, ?4, value FROM json_each(?7) WHERE ${p}`,
      ),
      bind(
        `UPDATE accounts SET doc_bytes = doc_bytes - (SELECT COALESCE(SUM(bytes), 0) FROM revisions
           WHERE sub = ?2 AND uid = ?4 AND rev <= ?9 - ${LIMITS.revisions}) WHERE sub = ?2 AND ${p}`,
      ),
      bind(
        `DELETE FROM revisions WHERE sub = ?2 AND uid = ?4 AND rev <= ?9 - ${LIMITS.revisions} AND ${p}`,
      ),
      bind(
        `DELETE FROM media_refs WHERE sub = ?2 AND uid = ?4 AND ${p} AND name NOT IN (
           SELECT j.value FROM revisions r, json_each(r.refs) j WHERE r.sub = ?2 AND r.uid = ?4)`,
      ),
      this.stmt(
        `UPDATE accounts SET seq = seq + 1,
           commits_today = CASE WHEN day = ?12 THEN commits_today + 1 ELSE 1 END, day = ?12,
           quiz_count = quiz_count + ?13, doc_bytes = doc_bytes + ?11
         WHERE sub = ?2 AND EXISTS(SELECT 1 FROM quizzes q WHERE q.sub = ?2 AND q.uid = ?4 AND q.rev = ?9
           AND q.content_hash = ?1 AND q.seq = accounts.seq + 1)`,
        a.hash,
        a.sub,
        a.now,
        a.uid,
        a.baseRev,
        a.gen,
        refs,
        a.refs.length,
        next,
        a.doc,
        a.bytes,
        day,
        create ? 1 : 0,
      ),
    ]);
    const head = await this.head(a.sub, a.uid);
    if (head && head.rev === next && head.hash === a.hash) return { ok: true, head };
    return this.explain(a.sub, a.uid, a.gen, a.refs, head);
  }

  /** Tombstone commit: removes the uid's revisions and refs at once (R12, no undelete). */
  async remove(
    sub: string,
    uid: string,
    baseRev: number,
    gen: string,
    now: number,
    day: number,
  ): Promise<MutationResult> {
    const next = baseRev + 1;
    // ?2 sub ?3 now ?4 uid ?5 baseRev ?6 gen ?9 next
    const p = `EXISTS(SELECT 1 FROM quizzes WHERE sub = ?2 AND uid = ?4 AND rev = ?9 AND deleted_at IS NOT NULL)`;
    const erased = await this.erasure.lookup(sub);
    const bind = (sql: string): D1Stmt =>
      this.stmt(sql, "", sub, now, uid, baseRev, gen, "", 0, next, null, null, null, null, erased);
    await this.d1.batch([
      bind(
        `UPDATE quizzes SET rev = ?9, content_hash = NULL, seq = (SELECT seq + 1 FROM accounts WHERE sub = ?2),
           updated_at = ?3, deleted_at = ?3
         WHERE sub = ?2 AND uid = ?4 AND rev = ?5 AND deleted_at IS NULL AND ${GUARDS}`,
      ),
      bind(
        `UPDATE accounts SET doc_bytes = doc_bytes - (SELECT COALESCE(SUM(bytes), 0) FROM revisions WHERE sub = ?2 AND uid = ?4)
         WHERE sub = ?2 AND ${p}`,
      ),
      this.rememberMedia(sub, uid),
      bind(`DELETE FROM revisions WHERE sub = ?2 AND uid = ?4 AND ${p}`),
      bind(`DELETE FROM media_refs WHERE sub = ?2 AND uid = ?4 AND ${p}`),
      this.stmt(
        `UPDATE accounts SET seq = seq + 1, quiz_count = quiz_count - 1,
           commits_today = CASE WHEN day = ?3 THEN commits_today + 1 ELSE 1 END, day = ?3
         WHERE sub = ?1 AND EXISTS(SELECT 1 FROM quizzes q WHERE q.sub = ?1 AND q.uid = ?2 AND q.rev = ?4
           AND q.deleted_at IS NOT NULL AND q.seq = accounts.seq + 1)`,
        sub,
        uid,
        day,
        next,
      ),
    ]);
    const head = await this.head(sub, uid);
    if (!head) return { ok: false, code: "NOT_FOUND" };
    if (head.rev === next && head.deleted) return { ok: true, head };
    return this.explain(sub, uid, gen, [], head);
  }

  private async explain(
    sub: string,
    uid: string,
    gen: string,
    refs: string[],
    head: Head | null,
  ): Promise<MutationResult> {
    if (await this.isErased(sub)) return { ok: false, code: "ACCOUNT_GONE" };
    if (await this.wipeOpen(sub)) return { ok: false, code: "RETRY_LATER" };
    const account = await this.account(sub);
    if (!account || account.gen !== gen) return { ok: false, code: "GEN_MISMATCH" };
    const missing = await this.missingRefs(sub, refs);
    if (missing.length > 0) return { ok: false, code: "MEDIA_MISSING", missing };
    if (!head) return { ok: false, code: "NOT_FOUND" };
    return { ok: false, code: "CONFLICT", head, recent: await this.recent(sub, uid) };
  }

  // ---- media ----------------------------------------------------------------------------------

  async mediaRow(
    sub: string,
    name: string,
  ): Promise<{ type: string; bytes: number; gc_at: number | null } | null> {
    return this.stmt(
      "SELECT type, bytes, gc_at FROM media WHERE sub = ? AND name = ?",
      sub,
      name,
    ).first();
  }

  /** Counters move only for a really new row (spec 2.14); a re-upload of a GC-marked row revives it. */
  async addMedia(
    sub: string,
    name: string,
    sha: string,
    type: string,
    bytes: number,
    now: number,
    day: number,
  ): Promise<void> {
    await this.d1.batch([
      this.stmt(
        `UPDATE accounts SET media_bytes = media_bytes + ?3, media_count = media_count + 1,
           uploads_today = CASE WHEN day = ?4 THEN uploads_today + 1 ELSE 1 END,
           upload_bytes_today = CASE WHEN day = ?4 THEN upload_bytes_today + ?3 ELSE ?3 END, day = ?4
         WHERE sub = ?1 AND NOT EXISTS(SELECT 1 FROM media WHERE sub = ?1 AND name = ?2)`,
        sub,
        name,
        bytes,
        day,
      ),
      this.stmt(
        "INSERT OR IGNORE INTO media (sub, name, sha256, type, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        sub,
        name,
        sha,
        type,
        bytes,
        now,
      ),
      this.stmt("UPDATE media SET gc_at = NULL WHERE sub = ? AND name = ?", sub, name),
    ]);
  }

  /** Cron GC (<= `budget` media per run): mark unreferenced media older than 24 h, then delete marked ones. */
  async gcMedia(now: number, budget: number): Promise<{ sub: string; name: string }[]> {
    const cut = now - LIMITS.gcAfterMs;
    await this.stmt("DELETE FROM room_pins WHERE until < ?", now).run();
    // Pins of an account that no longer exists (erased: the keyed erasure ids cannot be joined back to a
    // raw `sub`, but an erased account has no `accounts` row) go with the sweep; the purge job deletes them too.
    await this.stmt(
      "DELETE FROM room_pins WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.sub = room_pins.sub)",
    ).run();
    await this.stmt(
      `UPDATE media SET gc_at = ?1 WHERE gc_at IS NULL AND created_at < ?2
         AND NOT EXISTS(SELECT 1 FROM media_refs r WHERE r.sub = media.sub AND r.name = media.name)
         AND ${NOT_PINNED}`,
      now,
      cut,
    ).run();
    const { results } = await this.stmt(
      "SELECT sub, name, bytes FROM media WHERE gc_at IS NOT NULL AND gc_at < ? LIMIT ?",
      cut,
      budget,
    ).all<{ sub: string; name: string; bytes: number }>();
    const gone: { sub: string; name: string }[] = [];
    for (const row of results) {
      const claimed = await this.d1.batch([
        this.stmt(
          `UPDATE accounts SET media_bytes = media_bytes - ?3, media_count = media_count - 1
           WHERE sub = ?1 AND EXISTS(SELECT 1 FROM media WHERE sub = ?1 AND name = ?2 AND gc_at IS NOT NULL
             AND ${NOT_PINNED_ROW})`,
          row.sub,
          row.name,
          row.bytes,
          now,
        ),
        this.stmt(
          `DELETE FROM media WHERE sub = ?1 AND name = ?2 AND gc_at IS NOT NULL AND ${NOT_PINNED_ROW}`,
          row.sub,
          row.name,
          row.bytes,
          now,
        ),
      ]);
      if ((claimed[1]?.meta.changes ?? 0) > 0) gone.push({ sub: row.sub, name: row.name });
    }
    return gone;
  }

  // ---- room pins (spec 4.4) -----------------------------------------------------------------------

  /**
   * One batch: every name must exist in `media` for this sub (any `gc_at`), the rescue clears
   * `gc_at` (a commit's `refsOk` needs NULL) and the pins are written; both steps carry the same
   * guard, so a miss writes nothing. `names` are distinct and valid (the caller checked).
   */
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
    if (names.length === 0) return { ok: true };
    const list = JSON.stringify(names);
    // ?1 sub ?2 names ?3 count ?4 room ?5 until ?6 erasure lookup ids
    const guard = `(SELECT COUNT(*) FROM media WHERE sub = ?1 AND name IN (SELECT value FROM json_each(?2))) = ?3
      AND NOT EXISTS(SELECT 1 FROM erased_subjects WHERE sub IN (SELECT value FROM json_each(?6)))
      AND NOT EXISTS(SELECT 1 FROM lifecycle_jobs WHERE sub = ?1 AND kind = 'wipe' AND phase <> 'done')`;
    const erased = await this.erasure.lookup(sub);
    const bind = (sql: string): D1Stmt =>
      this.stmt(sql, sub, list, names.length, roomId, until, erased);
    await this.d1.batch([
      bind(
        `UPDATE media SET gc_at = NULL WHERE sub = ?1 AND gc_at IS NOT NULL
           AND name IN (SELECT value FROM json_each(?2)) AND ${guard}`,
      ),
      bind(
        `INSERT OR REPLACE INTO room_pins (room_id, sub, name, until)
         SELECT ?4, ?1, value, ?5 FROM json_each(?2) WHERE ${guard}`,
      ),
    ]);
    const pinned = await this.stmt(
      "SELECT COUNT(*) AS n FROM room_pins WHERE room_id = ? AND sub = ? AND name IN (SELECT value FROM json_each(?)) AND until = ?",
      roomId,
      sub,
      list,
      until,
    ).first<{ n: number }>();
    if (pinned?.n === names.length) return { ok: true };
    if ((await this.isErased(sub)) || (await this.wipeOpen(sub)))
      return { ok: false, code: "GONE" };
    const { results } = await this.stmt(
      "SELECT name FROM media WHERE sub = ? AND name IN (SELECT value FROM json_each(?))",
      sub,
      list,
    ).all<{ name: string }>();
    const have = new Set(results.map((r) => r.name));
    return { ok: false, code: "MEDIA_MISSING", missing: names.filter((n) => !have.has(n)) };
  }

  async unpinMedia(roomId: string): Promise<void> {
    await this.stmt("DELETE FROM room_pins WHERE room_id = ?", roomId).run();
  }

  /** Purge Phase B of an erased account (`Library.deletePins` and the entry RPC call this; the cron GC repeats it for erased subs). */
  async deletePins(sub: string): Promise<void> {
    await this.stmt("DELETE FROM room_pins WHERE sub = ?", sub).run();
  }

  // ---- cron / lifecycle store functions (F2 wires the receivers) ----------------------------------

  /** Prunes tombstones older than 90 d and raises each account's `tomb_floor_seq` first (R5). */
  async pruneTombstones(now: number): Promise<void> {
    const cut = now - LIMITS.tombstoneMs;
    await this.d1.batch([
      this.stmt(
        `UPDATE accounts SET tomb_floor_seq = CASE WHEN tomb_floor_seq > COALESCE((SELECT MAX(q.seq) FROM quizzes q
             WHERE q.sub = accounts.sub AND q.deleted_at IS NOT NULL AND q.deleted_at < ?1), 0)
           THEN tomb_floor_seq ELSE COALESCE((SELECT MAX(q.seq) FROM quizzes q
             WHERE q.sub = accounts.sub AND q.deleted_at IS NOT NULL AND q.deleted_at < ?1), 0) END
         WHERE EXISTS (SELECT 1 FROM quizzes q WHERE q.sub = accounts.sub
             AND q.deleted_at IS NOT NULL AND q.deleted_at < ?1)`,
        cut,
      ),
      this.stmt("DELETE FROM quizzes WHERE deleted_at IS NOT NULL AND deleted_at < ?", cut),
    ]);
  }
}
