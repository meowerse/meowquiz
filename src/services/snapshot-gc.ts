import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { contentHash } from "../core/content-hash";
import { parseQuiz, serializeQuiz, validateStructure } from "../core/quiz";
import { isQuizRevision } from "../core/session";
import { sessionQuizPath, sessionQuizQuarantinePath } from "./persistence";

/** Unreferenced snapshots stay recoverable for a week before collection. */
export const DEFAULT_SNAPSHOT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BATCH = 64;
const LEDGER_ATTEMPTS = 64;
const LIBRARY_HASH_CACHE_LIMIT = 128;

export interface SnapshotGcOptions {
  /** Configurable recovery grace; measured from the first scan that found no reference. */
  graceMs?: number;
  /** Injectable clock (ms since epoch) for deterministic maintenance/tests. */
  now?: number;
  /** Maximum snapshots inspected per run; the cursor continues with the next batch. */
  limit?: number;
  /** Optional caller-supplied revisions kept by this run only; production callers pass none. */
  keepRevisions?: Iterable<string>;
}

export interface SnapshotGcResult {
  /** Referenced (or concurrently reclaimed) snapshots kept this run. */
  kept: string[];
  /** Unreferenced snapshots still inside the recovery grace. */
  pending: string[];
  /** Unreferenced snapshots removed after the grace expired. */
  deleted: string[];
  /** Valid snapshots left for later bounded runs. */
  deferred: number;
  /** Non-revision names left untouched inside session-quiz/. */
  ignored: number;
}

interface GcState {
  candidates: Map<string, number>;
  /** When a reference last cleared a revision; prevents stale writers resurrecting old candidates. */
  cleared: Map<string, number>;
  cursor: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function validStamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseState(text: string | null): GcState {
  const state: GcState = { candidates: new Map(), cleared: new Map(), cursor: "" };
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.candidates)) return state;
  for (const [revision, since] of Object.entries(raw.candidates)) {
    if (isQuizRevision(revision) && validStamp(since)) state.candidates.set(revision, since);
  }
  if (isRecord(raw.cleared)) {
    for (const [revision, since] of Object.entries(raw.cleared)) {
      if (isQuizRevision(revision) && validStamp(since)) state.cleared.set(revision, since);
    }
  }
  if (typeof raw.cursor === "string" && isQuizRevision(raw.cursor)) state.cursor = raw.cursor;
  return state;
}

function sortedRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function serializeState(state: GcState): string {
  const cleared = sortedRecord(state.cleared);
  return JSON.stringify({
    v: 1,
    candidates: sortedRecord(state.candidates),
    ...(state.cleared.size > 0 ? { cleared } : {}),
    ...(state.cursor ? { cursor: state.cursor } : {}),
  });
}

function isEmptyState(state: GcState): boolean {
  return state.candidates.size === 0 && state.cleared.size === 0 && state.cursor === "";
}

function checkpointRevision(text: string | null): string | null {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.deleted === true || raw.schema !== 1) return null;
  const checkpoint = raw.checkpoint;
  if (!isRecord(checkpoint) || checkpoint.version !== 1) return null;
  return isQuizRevision(checkpoint.quizRevision) ? checkpoint.quizRevision : null;
}

const libraryHashCache = new Map<string, string>();

async function rawTextDigest(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function cachedQuizHash(text: string): Promise<string | null> {
  try {
    const digest = await rawTextDigest(text);
    const cached = libraryHashCache.get(digest);
    if (cached !== undefined) {
      libraryHashCache.delete(digest);
      libraryHashCache.set(digest, cached);
      return cached;
    }
    const hash = await contentHash(JSON.parse(text) as unknown);
    libraryHashCache.set(digest, hash);
    if (libraryHashCache.size > LIBRARY_HASH_CACHE_LIMIT) {
      const oldest = libraryHashCache.keys().next().value;
      if (oldest !== undefined) libraryHashCache.delete(oldest);
    }
    return hash;
  } catch {
    // Corrupt or non-quiz files are skipped by the library too; they reference nothing.
    return null;
  }
}

async function verifiedSnapshotFromText(text: string, revision: string): Promise<string | null> {
  try {
    const raw = parseJson(text);
    if (
      !isRecord(raw) ||
      raw.schema !== 1 ||
      raw.revision !== revision ||
      !isRecord(raw.quiz) ||
      "id" in raw.quiz ||
      !isQuizRevision(revision)
    ) {
      return null;
    }
    const quiz = parseQuiz(raw.quiz, "q");
    if (validateStructure(quiz).length > 0) return null;
    if ((await contentHash(serializeQuiz(quiz))) !== revision) return null;
    return text;
  } catch {
    return null;
  }
}

/** True only for a well-formed immutable snapshot whose quiz hashes to `revision`. */
export async function isSnapshotTextFor(text: string | null, revision: string): Promise<boolean> {
  if (text === null) return false;
  return (await verifiedSnapshotFromText(text, revision)) !== null;
}

interface ReferenceScan {
  refs: Set<string>;
  /** Verified snapshot text reconstructed from library quizzes selected by `wanted`. */
  snapshots: Map<string, string>;
}

async function collectLibraryReferences(
  storage: StorageAdapter,
  wanted?: ReadonlySet<string>,
): Promise<{ revisions: Set<string>; snapshots: Map<string, string> }> {
  const revisions = new Set<string>();
  const snapshots = new Map<string, string>();
  const names = await storage.list(DATA_LAYOUT.quizzes);
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    const text = await storage.readText(`${DATA_LAYOUT.quizzes}/${name}`);
    if (text === null) continue;
    const hash = await cachedQuizHash(text);
    if (hash === null) continue;
    revisions.add(hash);
    if (!wanted?.has(hash) || snapshots.has(hash)) continue;
    try {
      const quiz = parseQuiz(JSON.parse(text) as unknown, "q");
      if (validateStructure(quiz).length > 0) continue;
      if ((await contentHash(serializeQuiz(quiz))) !== hash) continue;
      snapshots.set(hash, JSON.stringify({ schema: 1, revision: hash, quiz: serializeQuiz(quiz) }));
    } catch {
      // Corrupt library quiz cannot reconstruct a snapshot; skip it.
    }
  }
  return { revisions, snapshots };
}

async function collectReferences(
  storage: StorageAdapter,
  keep: ReadonlySet<string>,
  wanted?: ReadonlySet<string>,
): Promise<ReferenceScan> {
  const refs = new Set(keep);
  const sessionRevision = checkpointRevision(await storage.readText(DATA_LAYOUT.session));
  if (sessionRevision) refs.add(sessionRevision);
  const library = await collectLibraryReferences(storage, wanted);
  for (const revision of library.revisions) refs.add(revision);
  return { refs, snapshots: library.snapshots };
}

async function hasFreshLedgerGrace(
  storage: StorageAdapter,
  revision: string,
  now: number,
  graceMs: number,
): Promise<boolean> {
  try {
    const state = parseState(await storage.readText(DATA_LAYOUT.snapshotGc));
    const since = state.candidates.get(revision);
    if (since === undefined) return false;
    // A future timestamp (clock moved back) or a recent restore reset is fresh grace.
    return !(now >= since && now - since >= graceMs);
  } catch {
    return true;
  }
}

async function writeTextExact(
  storage: StorageAdapter,
  path: string,
  contents: string,
  expected: string,
): Promise<boolean> {
  if (storage.writeTextIfNewer) {
    return storage.writeTextIfNewer(
      path,
      contents,
      1,
      (current) => (current === expected ? 0 : Number.POSITIVE_INFINITY),
      { kind: "exact", expected },
    );
  }
  if ((await storage.readText(path)) !== expected) return false;
  await storage.writeTextAtomic(path, contents);
  return true;
}

async function restoreVerifiedSnapshot(
  storage: StorageAdapter,
  path: string,
  revision: string,
  verified: string,
): Promise<void> {
  for (let attempt = 0; attempt < LEDGER_ATTEMPTS; attempt += 1) {
    const current = await storage.readText(path);
    if (current === verified) return;
    if (current !== null && (await isSnapshotTextFor(current, revision))) return;
    if (current === null) {
      if (await storage.writeTextIfAbsent(path, verified)) return;
      continue;
    }
    if (await writeTextExact(storage, path, verified, current)) return;
  }
  throw new Error("snapshot restore contention");
}

async function quarantineVerifiedSnapshot(
  storage: StorageAdapter,
  revision: string,
  verified: string,
): Promise<string> {
  const path = sessionQuizQuarantinePath(revision);
  const existing = await storage.readText(path);
  if (existing !== null && (await isSnapshotTextFor(existing, revision))) return existing;
  await storage.writeTextAtomic(path, verified);
  return verified;
}

async function recoverQuarantinedSnapshots(
  storage: StorageAdapter,
  keep: ReadonlySet<string>,
  now: number,
  graceMs: number,
): Promise<void> {
  const names = await storage.list(DATA_LAYOUT.sessionQuizQuarantine);
  const entries: { revision: string; path: string; verified: string }[] = [];
  for (const name of names) {
    const revision = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (!isQuizRevision(revision)) continue;
    const path = sessionQuizQuarantinePath(revision);
    const text = await storage.readText(path);
    if (text === null) continue;
    const verified = await verifiedSnapshotFromText(text, revision);
    if (verified === null) {
      // Invalid quarantine bytes are not a recovery copy; drop only the exact corrupt text.
      await storage.removeTextIfEqual(path, text);
      continue;
    }
    entries.push({ revision, path, verified });
  }
  if (entries.length === 0) return;
  let refs: Set<string> | null = null;
  try {
    refs = (await collectReferences(storage, keep)).refs;
  } catch {
    // Unreadable references: restore every valid copy rather than risk losing saved data.
    refs = null;
  }
  for (const entry of entries) {
    const restore =
      refs === null ||
      refs.has(entry.revision) ||
      (await hasFreshLedgerGrace(storage, entry.revision, now, graceMs));
    if (restore) {
      await restoreVerifiedSnapshot(
        storage,
        sessionQuizPath(entry.revision),
        entry.revision,
        entry.verified,
      );
    }
    // Referenced copies are restored first; unreferenced entries are safe to purge.
    await storage.removeTextIfEqual(entry.path, entry.verified);
  }
}

async function updateLedger<T>(
  storage: StorageAdapter,
  apply: (state: GcState) => T,
): Promise<{ state: GcState; result: T }> {
  for (let attempt = 0; attempt < LEDGER_ATTEMPTS; attempt += 1) {
    const before = await storage.readText(DATA_LAYOUT.snapshotGc);
    const state = parseState(before);
    const result = apply(state);
    const nextText = serializeState(state);
    if (before === null && isEmptyState(state)) return { state, result };
    if (nextText === (before ?? "")) return { state, result };
    if (before === null) {
      if (await storage.writeTextIfAbsent(DATA_LAYOUT.snapshotGc, nextText)) {
        return { state, result };
      }
      continue;
    }
    if (await writeTextExact(storage, DATA_LAYOUT.snapshotGc, nextText, before)) {
      return { state, result };
    }
  }
  throw new Error("snapshot GC ledger write contention");
}

function clearCandidate(state: GcState, revision: string, now: number): void {
  state.candidates.delete(revision);
  state.cleared.set(revision, Math.max(state.cleared.get(revision) ?? 0, now));
}

function positiveLimit(value: number | undefined): number {
  if (value === Number.POSITIVE_INFINITY) return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return DEFAULT_BATCH;
  return Math.floor(value);
}

/** Restores a caller's snapshot revisions (e.g. backup restore) to a fresh grace period. */
export async function rebaseSnapshotLedger(
  storage: StorageAdapter,
  revisions: Iterable<string>,
  now: number,
): Promise<void> {
  const list = new Set<string>();
  for (const revision of revisions) {
    if (isQuizRevision(revision)) list.add(revision);
  }
  if (list.size === 0) return;
  const stamp = validStamp(now) ? now : 0;
  await updateLedger(storage, (state) => {
    for (const revision of list) {
      const since = Math.max(
        stamp,
        state.candidates.get(revision) ?? 0,
        state.cleared.get(revision) ?? 0,
      );
      state.candidates.set(revision, since);
      state.cleared.delete(revision);
    }
  });
}

async function runGc(
  storage: StorageAdapter,
  options: SnapshotGcOptions,
): Promise<SnapshotGcResult> {
  const now =
    typeof options.now === "number" && Number.isFinite(options.now)
      ? Math.max(0, options.now)
      : Date.now();
  const graceMs =
    typeof options.graceMs === "number" && Number.isFinite(options.graceMs)
      ? Math.max(0, options.graceMs)
      : DEFAULT_SNAPSHOT_GRACE_MS;
  const limit = positiveLimit(options.limit);
  const keep = new Set<string>();
  for (const revision of options.keepRevisions ?? []) {
    if (isQuizRevision(revision)) keep.add(revision);
  }

  await recoverQuarantinedSnapshots(storage, keep, now, graceMs);
  const names = await storage.list(DATA_LAYOUT.sessionQuiz);
  const revisions: string[] = [];
  let ignored = 0;
  for (const name of names) {
    const revision = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (isQuizRevision(revision)) revisions.push(revision);
    else ignored += 1;
  }
  revisions.sort();
  const present = new Set(revisions);

  const selection = await updateLedger(storage, (state) => {
    for (const revision of state.candidates.keys()) {
      if (!present.has(revision)) state.candidates.delete(revision);
    }
    for (const revision of state.cleared.keys()) {
      if (!present.has(revision)) state.cleared.delete(revision);
    }
    if (revisions.length === 0) state.cursor = "";
    let selected: string[] = [];
    if (revisions.length > 0) {
      const after = state.cursor ? revisions.findIndex((revision) => revision > state.cursor) : -1;
      const start = after < 0 ? 0 : after;
      const count = limit === Number.POSITIVE_INFINITY ? revisions.length : limit;
      selected = revisions.slice(start, start + count);
      if (selected.length === revisions.length) {
        state.cursor = "";
      } else if (selected.length > 0) {
        const last = selected[selected.length - 1] ?? "";
        // A wrapped batch may move the cursor backward so earlier referenced snapshots do not
        // starve later orphans forever. Monotonicity only matters within one sequential pass.
        state.cursor = last;
      }
    }
    return selected;
  });
  const selected = selection.result;

  const result: SnapshotGcResult = {
    kept: [],
    pending: [],
    deleted: [],
    deferred: revisions.length - selected.length,
    ignored,
  };
  const refs =
    selected.length > 0 ? (await collectReferences(storage, keep)).refs : new Set<string>();

  const classified = await updateLedger(storage, (state) => {
    const kept: string[] = [];
    const pending: string[] = [];
    const stale: string[] = [];
    for (const revision of selected) {
      if (refs.has(revision)) {
        clearCandidate(state, revision, now);
        kept.push(revision);
        continue;
      }
      const since = state.candidates.get(revision);
      if (since === undefined) {
        const cleared = state.cleared.get(revision);
        // Never resurrect a candidate a concurrent reference cleared at this time or later.
        if (cleared === undefined || now > cleared) {
          state.candidates.set(revision, now);
          state.cleared.delete(revision);
        }
        pending.push(revision);
        continue;
      }
      if (now >= since && now - since >= graceMs) {
        state.candidates.delete(revision);
        state.cleared.set(revision, Math.max(state.cleared.get(revision) ?? 0, now));
        stale.push(revision);
      } else {
        pending.push(revision);
      }
    }
    return { kept, pending, stale };
  });
  result.kept.push(...classified.result.kept);
  result.pending.push(...classified.result.pending);

  const removedSnapshots = new Map<
    string,
    { path: string; verified: string | null; quarantined: string | null }
  >();
  for (const revision of classified.result.stale) {
    const path = sessionQuizPath(revision);
    const savedText = await storage.readText(path);
    if (savedText === null) continue;
    const verified = await verifiedSnapshotFromText(savedText, revision);
    // Quarantine validated bytes before removal: crash or restore write failure must not lose
    // a snapshot that a concurrent save, library or journal still needs.
    const quarantined =
      verified === null ? null : await quarantineVerifiedSnapshot(storage, revision, verified);
    // Remove only the exact stale bytes we inspected: a concurrent repair or restore wins.
    if (!(await storage.removeTextIfEqual(path, savedText))) {
      if (quarantined !== null) {
        const current = await storage.readText(path);
        if (current !== null && (await isSnapshotTextFor(current, revision))) {
          await storage.removeTextIfEqual(sessionQuizQuarantinePath(revision), quarantined);
        }
      }
      result.kept.push(revision);
      continue;
    }
    removedSnapshots.set(revision, { path, verified, quarantined });
  }

  if (removedSnapshots.size > 0) {
    // One fresh library/session scan decides restoration for the whole batch; per-revision
    // scans made a full batch cost up to 2×limit library reads and hashes.
    let fresh: ReferenceScan | null = null;
    try {
      fresh = await collectReferences(storage, keep, new Set(removedSnapshots.keys()));
    } catch {
      // An unreadable session/library must never leave a referenced snapshot deleted.
      fresh = null;
    }
    for (const [revision, removed] of removedSnapshots) {
      const restore =
        fresh === null ||
        fresh.refs.has(revision) ||
        (await hasFreshLedgerGrace(storage, revision, now, graceMs));
      if (!restore) {
        result.deleted.push(revision);
        continue;
      }
      const restored = removed.verified ?? fresh?.snapshots.get(revision) ?? null;
      if (restored !== null) {
        await restoreVerifiedSnapshot(storage, removed.path, revision, restored);
        result.kept.push(revision);
        if (removed.quarantined !== null) {
          await storage.removeTextIfEqual(sessionQuizQuarantinePath(revision), removed.quarantined);
        }
        continue;
      }
      // Never resurrect corrupt/tampered bytes; keep a concurrent valid repair if present.
      const current = await storage.readText(removed.path);
      if (current !== null && (await isSnapshotTextFor(current, revision))) {
        result.kept.push(revision);
        if (removed.quarantined !== null) {
          await storage.removeTextIfEqual(sessionQuizQuarantinePath(revision), removed.quarantined);
        }
      } else {
        result.deleted.push(revision);
      }
    }
  }

  if (result.deleted.length > 0) {
    const deleted = new Set(result.deleted);
    await updateLedger(storage, (state) => {
      for (const revision of deleted) {
        if (!state.candidates.has(revision)) state.cleared.delete(revision);
      }
    });
    for (const revision of result.deleted) {
      const removed = removedSnapshots.get(revision);
      if (removed?.quarantined) {
        await storage.removeTextIfEqual(sessionQuizQuarantinePath(revision), removed.quarantined);
      }
    }
  }
  return result;
}

const runs = new WeakMap<StorageAdapter, Promise<unknown>>();

/** Bounded, serialized snapshot collection; safe to call at startup and maintenance points. */
export function collectSessionSnapshots(
  storage: StorageAdapter,
  options: SnapshotGcOptions = {},
): Promise<SnapshotGcResult> {
  const previous = runs.get(storage) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => runGc(storage, options));
  runs.set(storage, next);
  void next.catch(() => undefined);
  return next;
}
