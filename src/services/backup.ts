import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { isQuizRevision } from "../core/session";
import { clearMediaCache } from "./media";
import { validVideo, VIDEO_NAME } from "../core/video";
import { parseQuizAliases, recordQuizAliases } from "./quiz-aliases";
import { isSnapshotTextFor, rebaseSnapshotLedger } from "./snapshot-gc";
import { sessionQuizPath, sessionQuizQuarantinePath } from "./persistence";
import { spaceAccountSub } from "./scoped-storage";
import { t } from "../i18n";

/** Thrown by our own size guards inside the unzip filter; passed through, not re-wrapped. */
class LimitError extends Error {}

/**
 * Portable full-data backup: every quiz, every referenced image, the stage
 * wallpaper, settings and the resumable session. Copying the resulting file to
 * another PC (or unzipping it next to meowquiz.exe in a portable `data/` root)
 * recreates the exact same show, not just one quiz.
 */
const BACKUP_FORMAT = "meowquiz.backup";
const BACKUP_VERSION = 1;
export const MAX_BACKUP = 512 * 1024 * 1024;
const MAX_ENTRIES = 6000;
const ROOT_FILES = new Set<string>([
  DATA_LAYOUT.settings,
  DATA_LAYOUT.session,
  DATA_LAYOUT.quizAliases,
]);

interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  format_version: number;
  created_at: string;
  files: string[];
}

// oxlint-disable-next-line no-control-regex -- Windows forbids control characters in file names
const UNSAFE_NAME = /[\u0000-\u001f<>:"/\\|?*]/;
const RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

/** Cross-platform file name: any language, but no separators or reserved chars. */
function safeName(name: string): boolean {
  const base = name.split(".")[0]?.trim().toLowerCase() ?? "";
  return (
    name.length > 0 &&
    name.length <= 160 &&
    name !== "." &&
    name !== ".." &&
    !UNSAFE_NAME.test(name) &&
    !name.endsWith(".") &&
    !name.endsWith(" ") &&
    !RESERVED_NAMES.has(base)
  );
}

function isAllowedPath(path: string): boolean {
  if (ROOT_FILES.has(path)) return true;
  const [root, ...rest] = path.split("/");
  if (root === DATA_LAYOUT.sessionQuiz) {
    const name = rest.length === 1 ? rest[0] : undefined;
    return name !== undefined && name.endsWith(".json") && isQuizRevision(name.slice(0, -5));
  }
  if (
    root !== DATA_LAYOUT.quizzes &&
    root !== DATA_LAYOUT.media &&
    root !== DATA_LAYOUT.backgrounds
  ) {
    return false;
  }
  return rest.length >= 1 && rest.length <= 2 && rest.every(safeName);
}

const COMPRESSED = /\.(png|jpe?g|webp|mp4|webm)$/i;
/** Zip end record, plus the manifest's own headers and fixed fields. */
const PART_BASE = 512;

interface Entry {
  path: string;
  size: number;
  read: () => Promise<Uint8Array | null>;
}

/** Upper bound of what one file adds to an archive: data, both zip headers and its manifest line. */
function weight({ path, size }: Entry): number {
  const name = strToU8(path).byteLength;
  // Deflate can grow incompressible data by a few bytes per block.
  return size + Math.ceil(size / 16_000) * 5 + 3 * name + 96;
}

/** A question or background video: its name, size and content are checked. */
function isStoredVideo(path: string): boolean {
  const root = path.split("/")[0];
  return (
    (root === DATA_LAYOUT.media || root === DATA_LAYOUT.backgrounds) && /\.(mp4|webm)$/i.test(path)
  );
}

/** Lists files with their sizes; contents are read later, one part at a time. */
async function collect(
  storage: StorageAdapter,
  root: string,
  into: Entry[],
  skipped: string[],
): Promise<void> {
  const add = async (path: string): Promise<void> => {
    if (!isAllowedPath(path)) return;
    // Restore refuses the whole archive over one such name, so it stays behind.
    if (isStoredVideo(path)) {
      if (!VIDEO_NAME.test(path.slice(path.lastIndexOf("/") + 1))) {
        skipped.push(path);
        return;
      }
    }
    const { files, bytes } = await storage.measure(path);
    if (files > 0) into.push({ path, size: bytes, read: () => storage.readBytes(path) });
  };
  for (const name of await storage.list(root)) {
    if (!safeName(name)) continue;
    const path = `${root}/${name}`;
    const children = await storage.list(path);
    if (children.length === 0) await add(path);
    for (const child of children) if (safeName(child)) await add(`${path}/${child}`);
  }
}

export interface BackupResult {
  bytes: Uint8Array;
  filename: string;
  files: number;
  size: number;
  /** 1-based; `parts` is 1 for an ordinary backup. */
  part: number;
  parts: number;
  /** Files left out so far because restore would refuse them. */
  skipped: string[];
}

/**
 * Greedy split in the given order (media first). `tail` (quizzes, snapshots, session, settings)
 * moves to a fresh part whole when it would straddle two but fits in one.
 */
function plan(media: Entry[], tail: Entry[], cap: number): Entry[][] {
  const parts: Entry[][] = [[]];
  let used = PART_BASE;
  const fresh = (): void => {
    parts.push([]);
    used = PART_BASE;
  };
  const add = (entry: Entry): void => {
    const cost = weight(entry);
    if (PART_BASE + cost > cap) throw new Error(t("err.backupItemTooBig", { name: entry.path }));
    // One entry is backup.json.
    if (used + cost > cap || (parts.at(-1)?.length ?? 0) >= MAX_ENTRIES - 1) fresh();
    parts.at(-1)?.push(entry);
    used += cost;
  };
  for (const entry of media) add(entry);
  const rest = tail.reduce((sum, entry) => sum + weight(entry), 0);
  if (used > PART_BASE && used + rest > cap && PART_BASE + rest <= cap) fresh();
  for (const entry of tail) add(entry);
  return parts;
}

/**
 * The whole data set as one or more archives, each restorable on its own and none above `cap`.
 * Only the part being built is held in memory.
 */
export async function* backupParts(
  storage: StorageAdapter,
  cap = MAX_BACKUP,
): AsyncGenerator<BackupResult, void, undefined> {
  const skipped: string[] = [];
  const media: Entry[] = [];
  const tail: Entry[] = [];
  await collect(storage, DATA_LAYOUT.media, media, skipped);
  await collect(storage, DATA_LAYOUT.backgrounds, media, skipped);
  await collect(storage, DATA_LAYOUT.quizzes, tail, skipped);
  await collect(storage, DATA_LAYOUT.sessionQuiz, tail, skipped);
  const sessionBytes = await storage.readBytes(DATA_LAYOUT.session);
  if (sessionBytes) {
    const revision = restoredCheckpointRevision(strFromU8(sessionBytes));
    const canonical = revision ? sessionQuizPath(revision) : null;
    if (revision && canonical && !tail.some((entry) => entry.path === canonical)) {
      // A GC crash can leave the checkpoint's only valid snapshot copy in quarantine.
      try {
        const text = await storage.readText(sessionQuizQuarantinePath(revision));
        if (text !== null && (await isSnapshotTextFor(text, revision))) {
          const bytes = strToU8(text);
          tail.push({ path: canonical, size: bytes.byteLength, read: async () => bytes });
        }
      } catch {
        // Unreadable quarantine: export the rest of the data unchanged.
      }
    }
  }
  for (const name of ROOT_FILES) {
    const { files, bytes } = await storage.measure(name);
    if (files > 0) tail.push({ path: name, size: bytes, read: () => storage.readBytes(name) });
  }

  const planned = plan(media, tail, cap);
  // One stamp per export, with the time: "Restore last" takes the last name in sort order, and `T`
  // sorts after the `.` of older date-only names.
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "");
  for (const [index, entries] of planned.entries()) {
    const files = new Map<string, Uint8Array>();
    let size = 0;
    for (const { path, read } of entries) {
      const bytes = await read();
      if (!bytes) continue;
      files.set(path, bytes);
      size += bytes.byteLength;
    }
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      format_version: BACKUP_VERSION,
      created_at: new Date().toISOString(),
      files: [...files.keys()].toSorted(),
    };
    const zipped: Zippable = {
      "backup.json": [strToU8(JSON.stringify(manifest, null, 2)), { level: 6 }],
    };
    for (const [path, bytes] of files) {
      // Media is already compressed; deflating them wastes CPU for no gain.
      zipped[path] = [bytes, { level: COMPRESSED.test(path) ? 0 : 6 }];
    }
    const archive = zipSync(zipped, { level: 6 });
    // Files can grow between planning and reading.
    if (archive.byteLength > cap) throw new Error(t("err.backupTooMuchData"));
    const part = index + 1;
    const label = planned.length > 1 ? `-part${part}of${planned.length}` : "";
    yield {
      bytes: archive,
      filename: `meowquiz-backup-${stamp}${label}.mquiz`,
      files: files.size,
      size,
      part,
      parts: planned.length,
      skipped: [...skipped],
    };
  }
}

/** A backup that must be one file; throws when the data needs several. */
export async function exportBackup(storage: StorageAdapter): Promise<BackupResult> {
  for await (const backup of backupParts(storage)) {
    if (backup.parts > 1) break;
    return backup;
  }
  throw new Error(t("err.backupTooMuchData"));
}

function parseManifest(bytes: Uint8Array): BackupManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(strFromU8(bytes));
  } catch {
    throw new Error(t("err.backupCorrupt"));
  }
  if (typeof raw !== "object" || raw === null) throw new Error(t("err.backupCorrupt"));
  const manifest = raw as Partial<BackupManifest>;
  if (manifest.format !== BACKUP_FORMAT || manifest.format_version !== BACKUP_VERSION) {
    throw new Error(t("err.backupIncompatible"));
  }
  if (!Array.isArray(manifest.files) || !manifest.files.every((file) => typeof file === "string")) {
    throw new Error(t("err.backupFileListCorrupt"));
  }
  return manifest as BackupManifest;
}

export interface RestoreResult {
  files: number;
  quizzes: number;
  settings: boolean;
  session: boolean;
}

/**
 * A restored save replaces the one a `transferred` promotion record (sync/connected/promotion.ts,
 * same file name) pointed at; left behind, the record would hide the restored game forever. A
 * `pending` record is kept: it holds the create key, and the promotion run drops it itself when the
 * save hash no longer matches.
 */
async function dropTransferredRecord(storage: StorageAdapter): Promise<void> {
  try {
    const record = JSON.parse((await storage.readText("promotion.json")) ?? "null") as {
      state?: string;
    } | null;
    if (record?.state === "transferred") await storage.remove("promotion.json");
  } catch {
    // unreadable record: the host treats it as none
  }
}

/** Restores one snapshot without racing a concurrent GC removal/repair: an already valid
 * same-revision snapshot is kept, and writes are create-if-absent or exact-CAS retried. */
async function restoreSnapshotLooking(
  storage: StorageAdapter,
  path: string,
  revision: string,
  expected: string,
): Promise<void> {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const current = await storage.readText(path);
    if (current === expected) return;
    if (current !== null && (await isSnapshotTextFor(current, revision))) return;
    if (current === null) {
      if (await storage.writeTextIfAbsent(path, expected)) return;
      continue;
    }
    if (storage.writeTextIfNewer) {
      const wrote = await storage.writeTextIfNewer(
        path,
        expected,
        1,
        (text) => (text === current ? 0 : Number.POSITIVE_INFINITY),
        { kind: "exact", expected: current },
      );
      if (wrote) return;
      continue;
    }
    if ((await storage.readText(path)) !== current) continue;
    await storage.writeTextAtomic(path, expected);
    return;
  }
  throw new Error(t("op.actionFailed"));
}

function restoredCheckpointRevision(text: string): string | null {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const envelope = raw as { deleted?: unknown; schema?: unknown; checkpoint?: unknown };
    if (envelope.deleted === true || envelope.schema !== 1) return null;
    if (typeof envelope.checkpoint !== "object" || envelope.checkpoint === null) return null;
    const checkpoint = envelope.checkpoint as { version?: unknown; quizRevision?: unknown };
    if (checkpoint.version !== 1 || typeof checkpoint.quizRevision !== "string") return null;
    return isQuizRevision(checkpoint.quizRevision) ? checkpoint.quizRevision : null;
  } catch {
    return null;
  }
}

/**
 * Validates the whole archive before writing anything, then restores it as a
 * merge: existing quizzes with the same id are replaced, everything else stays.
 * Nothing is deleted, so a partial backup can never wipe the current library.
 */
/** Legacy ids continue to resolve in the restored tree as well. */
export async function restoreBackup(
  storage: StorageAdapter,
  archive: Uint8Array,
  scope = "local",
  now = Date.now(),
): Promise<RestoreResult> {
  if (archive.byteLength === 0 || archive.byteLength > MAX_BACKUP) {
    throw new Error(t("err.archiveEmptyOrHuge"));
  }
  let files: Record<string, Uint8Array>;
  let seen = 0;
  let count = 0;
  try {
    // The filter runs on the central directory, before decompression, so a
    // small zip bomb cannot exhaust memory on the way to the size check.
    files = unzipSync(archive, {
      filter: (file) => {
        count += 1;
        seen += file.originalSize;
        if (count > MAX_ENTRIES) throw new LimitError(t("err.archiveTooManyFiles"));
        if (file.originalSize > MAX_BACKUP || seen > MAX_BACKUP) {
          throw new LimitError(t("err.archiveHugeUnpacked"));
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof LimitError) throw error;
    throw new Error(t("err.zipUnreadable"), { cause: error });
  }
  const names = Object.keys(files);
  if (names.length > MAX_ENTRIES) throw new Error(t("err.archiveTooManyFiles"));

  const manifestBytes = files["backup.json"];
  if (!manifestBytes) throw new Error(t("err.archiveNoBackupJson"));
  const manifest = parseManifest(manifestBytes);
  const declared = new Set(manifest.files);
  if (manifest.files.length > MAX_ENTRIES) throw new Error(t("err.backupTooManyEntries"));
  const exact = new Set<string>();
  const lowered = new Set<string>();
  for (const name of manifest.files) {
    if (exact.has(name)) throw new Error(t("err.fileDuplicate", { name }));
    exact.add(name);
    const key = name.toLowerCase();
    // Cross-platform restore: two names differing only by case would silently
    // collapse into one file on Windows/macOS.
    if (lowered.has(key)) throw new Error(t("err.pathsDifferByCase", { name }));
    lowered.add(key);
  }

  // Validate every declared file (and its path) before the first write so a
  // corrupt archive can never leave a partially restored library.
  for (const name of names) {
    if (name === "backup.json" || name.endsWith("/")) continue;
    if (!declared.has(name)) throw new Error(t("err.archiveExtraFile", { name }));
    if (!isAllowedPath(name)) throw new Error(t("err.archiveBadPath", { name }));
    const bytes = files[name];
    if (!bytes) throw new Error(t("err.fileNotUnpacked", { name }));
  }
  for (const name of manifest.files) {
    if (name === "backup.json") throw new Error(t("err.backupJsonListed"));
    if (!isAllowedPath(name)) throw new Error(t("err.archiveBadPath", { name }));
    const bytes = files[name];
    if (!bytes) throw new Error(t("err.archiveMissingFile", { name }));
    // Videos are a trust boundary: name, size and container must agree before anything is written.
    if (isStoredVideo(name)) {
      const file = name.slice(name.lastIndexOf("/") + 1);
      if (!validVideo(file, bytes)) throw new Error(t("err.videoCorrupt", { file }));
    }
  }

  const restoreNow = Number.isFinite(now) && now >= 0 ? now : Date.now();
  const restoredSnapshots = new Map<string, { path: string; bytes: Uint8Array }>();
  const snapshotPrefix = `${DATA_LAYOUT.sessionQuiz}/`;
  for (const name of manifest.files) {
    if (!name.startsWith(snapshotPrefix)) continue;
    const file = name.slice(snapshotPrefix.length);
    const bytes = files[name];
    const revision = file.endsWith(".json") ? file.slice(0, -5) : "";
    if (bytes && isQuizRevision(revision)) restoredSnapshots.set(revision, { path: name, bytes });
  }
  // Rebase every restored snapshot to a fresh grace before writing it: an old ledger deadline
  // from a replaced snapshot must not delete a restored orphan immediately.
  if (restoredSnapshots.size > 0) {
    await rebaseSnapshotLedger(storage, restoredSnapshots.keys(), restoreNow);
  }
  const restoresSettings = manifest.files.includes(DATA_LAYOUT.settings);
  const restoresSession = manifest.files.includes(DATA_LAYOUT.session);
  let quizzes = 0;
  for (const name of manifest.files) {
    if (name === DATA_LAYOUT.session || name === DATA_LAYOUT.quizAliases) continue;
    const bytes = files[name];
    if (!bytes) throw new Error(t("err.archiveMissingFile", { name }));
    await storage.writeBytesAtomic(name, bytes);
    if (name.startsWith(`${DATA_LAYOUT.quizzes}/`) && name.endsWith(".json")) quizzes += 1;
  }
  if (manifest.files.includes(DATA_LAYOUT.session)) {
    const sessionBytes = files[DATA_LAYOUT.session];
    if (!sessionBytes) throw new Error(t("err.archiveMissingFile", { name: DATA_LAYOUT.session }));
    await storage.writeBytesAtomic(DATA_LAYOUT.session, sessionBytes);
    // Write session.json after its snapshots, then verify/repair the restored session snapshot:
    // a concurrent GC that collected it before this write must not leave a dead checkpoint.
    const sessionText = strFromU8(sessionBytes);
    const revision = restoredCheckpointRevision(sessionText);
    const restored = revision ? restoredSnapshots.get(revision) : undefined;
    if (revision && restored) {
      await restoreSnapshotLooking(storage, restored.path, revision, strFromU8(restored.bytes));
    }
  }
  const aliasBytes = files[DATA_LAYOUT.quizAliases];
  if (manifest.files.includes(DATA_LAYOUT.quizAliases) && aliasBytes) {
    // Merge restored redirects into the current map; never drop local aliases.
    await recordQuizAliases(storage, parseQuizAliases(strFromU8(aliasBytes)));
  }
  if (restoresSession) await dropTransferredRecord(storage);
  if (restoredSnapshots.size > 0) {
    // A concurrent sweep may have cleared the pre-write rebase; restore fresh grace once more.
    await rebaseSnapshotLedger(storage, restoredSnapshots.keys(), restoreNow);
  }
  clearMediaCache(storage);
  // Only a successful restore that replaced settings/session supersedes this scope's journals.
  if (restoresSettings || restoresSession) {
    const { dropJournal } = await import("./persistence");
    dropJournal(scope, (await spaceAccountSub(storage)) ?? undefined);
  }
  return {
    files: manifest.files.length,
    quizzes,
    settings: restoresSettings,
    session: restoresSession,
  };
}
