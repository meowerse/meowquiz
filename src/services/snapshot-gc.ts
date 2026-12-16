import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { contentHash } from "../core/content-hash";
import { isQuizRevision } from "../core/session";
import { sessionQuizPath } from "./persistence";

/** Unreferenced snapshots stay recoverable for a week before collection. */
export const DEFAULT_SNAPSHOT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BATCH = 64;

export interface SnapshotGcOptions {
  /** Configurable recovery grace; measured from the first scan that found no reference. */
  graceMs?: number;
  /** Injectable clock (ms since epoch) for deterministic maintenance/tests. */
  now?: number;
  /** Maximum snapshots inspected per run; the cursor continues with the next batch. */
  limit?: number;
  /** Active/in-memory revisions that are not on disk references yet. */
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

function parseState(text: string | null): GcState {
  const state: GcState = { candidates: new Map(), cursor: "" };
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.candidates)) return state;
  for (const [revision, since] of Object.entries(raw.candidates)) {
    if (
      isQuizRevision(revision) &&
      typeof since === "number" &&
      Number.isFinite(since) &&
      since >= 0
    )
      state.candidates.set(revision, since);
  }
  if (typeof raw.cursor === "string" && isQuizRevision(raw.cursor)) state.cursor = raw.cursor;
  return state;
}

function serializeState(state: GcState): string {
  const candidates = Object.fromEntries(
    [...state.candidates].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return JSON.stringify({
    v: 1,
    candidates,
    ...(state.cursor ? { cursor: state.cursor } : {}),
  });
}

function checkpointRevision(text: string | null): string | null {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.deleted === true || raw.schema !== 1) return null;
  const checkpoint = raw.checkpoint;
  if (!isRecord(checkpoint) || checkpoint.version !== 1) return null;
  return isQuizRevision(checkpoint.quizRevision) ? checkpoint.quizRevision : null;
}

async function isInUse(
  storage: StorageAdapter,
  revision: string,
  keep: ReadonlySet<string>,
): Promise<boolean> {
  if (keep.has(revision)) return true;
  try {
    return checkpointRevision(await storage.readText(DATA_LAYOUT.session)) === revision;
  } catch {
    // An unreadable session must never turn into permission to delete its snapshot.
    return true;
  }
}

async function collectReferences(
  storage: StorageAdapter,
  keep: ReadonlySet<string>,
): Promise<Set<string>> {
  const refs = new Set(keep);
  const sessionRevision = checkpointRevision(await storage.readText(DATA_LAYOUT.session));
  if (sessionRevision) refs.add(sessionRevision);
  const names = await storage.list(DATA_LAYOUT.quizzes);
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    const text = await storage.readText(`${DATA_LAYOUT.quizzes}/${name}`);
    if (text === null) continue;
    try {
      const raw: unknown = JSON.parse(text);
      refs.add(await contentHash(raw));
    } catch {
      // Corrupt or non-quiz files are skipped by the library too; they reference nothing.
    }
  }
  return refs;
}

function positiveLimit(value: number | undefined): number {
  if (value === Number.POSITIVE_INFINITY) return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return DEFAULT_BATCH;
  return Math.floor(value);
}

async function runGc(
  storage: StorageAdapter,
  options: SnapshotGcOptions,
): Promise<SnapshotGcResult> {
  const now =
    typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const graceMs =
    typeof options.graceMs === "number" && Number.isFinite(options.graceMs)
      ? Math.max(0, options.graceMs)
      : DEFAULT_SNAPSHOT_GRACE_MS;
  const limit = positiveLimit(options.limit);
  const keep = new Set<string>();
  for (const revision of options.keepRevisions ?? []) {
    if (isQuizRevision(revision)) keep.add(revision);
  }

  const names = await storage.list(DATA_LAYOUT.sessionQuiz);
  const revisions: string[] = [];
  let ignored = 0;
  for (const name of names) {
    const revision = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (isQuizRevision(revision)) revisions.push(revision);
    else ignored += 1;
  }
  revisions.sort();

  const stateText = await storage.readText(DATA_LAYOUT.snapshotGc);
  const state = parseState(stateText);
  const present = new Set(revisions);
  for (const revision of state.candidates.keys()) {
    if (!present.has(revision)) state.candidates.delete(revision);
  }
  if (revisions.length === 0) state.cursor = "";

  let selected: string[] = [];
  if (revisions.length > 0) {
    const after = state.cursor ? revisions.findIndex((revision) => revision > state.cursor) : -1;
    const start = after < 0 ? 0 : after;
    const count = limit === Number.POSITIVE_INFINITY ? revisions.length : limit;
    selected = revisions.slice(start, start + count);
    if (selected.length === revisions.length) state.cursor = "";
    else if (selected.length > 0) state.cursor = selected[selected.length - 1] ?? "";
  }

  const result: SnapshotGcResult = {
    kept: [],
    pending: [],
    deleted: [],
    deferred: revisions.length - selected.length,
    ignored,
  };
  const refs = selected.length > 0 ? await collectReferences(storage, keep) : new Set<string>();
  const stale: string[] = [];
  for (const revision of selected) {
    if (refs.has(revision)) {
      state.candidates.delete(revision);
      result.kept.push(revision);
      continue;
    }
    const since = state.candidates.get(revision);
    if (since === undefined) {
      state.candidates.set(revision, now);
      result.pending.push(revision);
      continue;
    }
    if (now - since >= graceMs) {
      state.candidates.delete(revision);
      stale.push(revision);
    } else {
      result.pending.push(revision);
    }
  }

  const nextText = serializeState(state);
  const emptyNext = state.candidates.size === 0 && state.cursor === "";
  if (nextText !== (stateText ?? "") && !(stateText === null && emptyNext)) {
    // Record the new state before deleting anything: a failed metadata write aborts the sweep.
    await storage.writeTextAtomic(DATA_LAYOUT.snapshotGc, nextText);
  }

  for (const revision of stale) {
    const path = sessionQuizPath(revision);
    const savedText = await storage.readText(path);
    if (savedText === null) continue;
    if (await isInUse(storage, revision, keep)) {
      result.kept.push(revision);
      continue;
    }
    await storage.remove(path);
    // A concurrent tab may have committed a checkpoint for this revision during removal.
    if (await isInUse(storage, revision, keep)) {
      await storage.writeTextAtomic(path, savedText);
      result.kept.push(revision);
    } else {
      result.deleted.push(revision);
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
