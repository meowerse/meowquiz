import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { isQuizRevision } from "../core/session";
import { clearMediaCache } from "./media";
import { validVideo } from "../core/video";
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

async function collect(
  storage: StorageAdapter,
  dir: string,
  into: Map<string, Uint8Array>,
): Promise<void> {
  for (const name of await storage.list(dir)) {
    if (!safeName(name)) continue;
    const path = `${dir}/${name}`;
    const bytes = await storage.readBytes(path);
    if (bytes) {
      if (isAllowedPath(path)) into.set(path, bytes);
    } else {
      await collect(storage, path, into);
    }
  }
}

export interface BackupResult {
  bytes: Uint8Array;
  filename: string;
  files: number;
  size: number;
}

export async function exportBackup(storage: StorageAdapter): Promise<BackupResult> {
  const files = new Map<string, Uint8Array>();
  for (const root of [
    DATA_LAYOUT.quizzes,
    DATA_LAYOUT.media,
    DATA_LAYOUT.backgrounds,
    DATA_LAYOUT.sessionQuiz,
  ]) {
    await collect(storage, root, files);
  }
  for (const name of ROOT_FILES) {
    const bytes = await storage.readBytes(name);
    if (bytes) files.set(name, bytes);
  }
  const sessionBytes = files.get(DATA_LAYOUT.session);
  if (sessionBytes) {
    const revision = restoredCheckpointRevision(strFromU8(sessionBytes));
    const canonical = revision ? sessionQuizPath(revision) : null;
    if (revision && canonical && !files.has(canonical)) {
      // A GC crash can leave the checkpoint's only valid snapshot copy in quarantine.
      try {
        const text = await storage.readText(sessionQuizQuarantinePath(revision));
        if (text !== null && (await isSnapshotTextFor(text, revision))) {
          files.set(canonical, strToU8(text));
        }
      } catch {
        // Unreadable quarantine: export the rest of the data unchanged.
      }
    }
  }

  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    format_version: BACKUP_VERSION,
    created_at: new Date().toISOString(),
    files: [...files.keys()].toSorted(),
  };
  if (files.size > MAX_ENTRIES) throw new Error(t("err.backupTooManyFiles"));
  const entries: Zippable = {
    "backup.json": [strToU8(JSON.stringify(manifest, null, 2)), { level: 6 }],
  };
  let size = 0;
  for (const [path, bytes] of files) {
    size += bytes.byteLength;
    // Media is already compressed; deflating them wastes CPU for no gain.
    entries[path] = [bytes, { level: /\.(png|jpe?g|webp|mp4|webm)$/i.test(path) ? 0 : 6 }];
  }
  if (size > MAX_BACKUP) throw new Error(t("err.backupTooMuchData"));
  const archive = zipSync(entries, { level: 6 });
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    bytes: archive,
    filename: `meowquiz-backup-${stamp}.mquiz`,
    files: files.size,
    size,
  };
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
    if (name.startsWith(`${DATA_LAYOUT.media}/`) && /\.(mp4|webm)$/i.test(name)) {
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
