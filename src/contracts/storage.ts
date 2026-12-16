import { t } from "../i18n";
/** Storage boundary. UI never touches the filesystem; it uses this adapter. */

export interface StorageInfo {
  root: string;
  portable: boolean;
  fallback: boolean;
  /** Writes are lost on reload. This adapter cannot hold an independent recovery copy. */
  volatile?: boolean;
}

export interface StorageAdapter {
  info(): Promise<StorageInfo>;
  readText(path: string): Promise<string | null>;
  writeTextAtomic(path: string, contents: string): Promise<void>;
  /** Atomically create a text file only if it does not exist; returns false if present. */
  writeTextIfAbsent(path: string, contents: string): Promise<boolean>;
  /**
   * Compare and write in one transaction when supported; equal stamps keep the first value.
   * Native adapters use `guard` to reproduce the `readStamp` callback inside their lock.
   */
  writeTextIfNewer?(
    path: string,
    contents: string,
    stamp: number,
    readStamp: (text: string | null) => number,
    guard: WriteGuard,
  ): Promise<boolean>;
  readBytes(path: string): Promise<Uint8Array | null>;
  writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** Atomically remove a text file only when its current text equals `expected`. */
  removeTextIfEqual(path: string, expected: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  list(path: string): Promise<string[]>;
  /** Top-level names in the data root; used by legacy import, never traversal. */
  listRoot(): Promise<string[]>;
  /** Recursive file count and byte size for a directory (storage stats). */
  measure(path: string): Promise<StorageMeasure>;
  openFolder(): Promise<void>;
}

/** Serialisable comparison predicates mirroring the persistence `readStamp` callbacks. */
export type WriteGuard =
  | { kind: "saved_at" }
  | { kind: "exact"; expected: string }
  | { kind: "session"; generation: number; sessionId: string; quizId: string };

export interface StorageMeasure {
  files: number;
  bytes: number;
}

export const DATA_LAYOUT = {
  settings: "settings.json",
  quizzes: "quizzes",
  media: "media",
  backgrounds: "backgrounds",
  session: "session.json",
  /** Content-addressed immutable quiz snapshots for compact session checkpoints. */
  sessionQuiz: "session-quiz",
  /** Unreferenced-since ledger for snapshot garbage collection; never part of backups. */
  snapshotGc: "session-quiz-gc.json",
  /** Durable pre-delete snapshot copies for GC recovery; excluded from backups, legacy and listings. */
  sessionQuizQuarantine: "session-quiz-quarantine",
  /** Legacy title/slug/uid to immutable local quiz id redirects. */
  quizAliases: "quiz-aliases.json",
  /** Per-account cloud caches (`accounts/<k>/...`); never part of backup, legacy import or stats. */
  accounts: "accounts",
} as const;

/** Reject traversal, absolute paths and empty segments before any adapter call. */
export function assertSafePath(path: string): string {
  const normalised = path.replace(/\\/g, "/").trim();
  if (!normalised || normalised.startsWith("/") || /^[A-Za-z]:/.test(normalised)) {
    throw new Error(t("err.invalidPath", { path }));
  }
  const segments = normalised.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(t("err.invalidPath", { path }));
    }
  }
  return segments.join("/");
}
