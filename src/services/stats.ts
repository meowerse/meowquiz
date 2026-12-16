import { DATA_LAYOUT, type StorageAdapter, type StorageMeasure } from "../contracts/storage";
import { fmtNumber, t } from "../i18n";

export interface StorageStats {
  quizzes: StorageMeasure;
  media: StorageMeasure;
  backgrounds: StorageMeasure;
  snapshots: StorageMeasure;
  totalFiles: number;
  totalBytes: number;
}

/** File counts and sizes for the settings data panel; parallel and read-only. */
export async function loadStorageStats(storage: StorageAdapter): Promise<StorageStats> {
  const [quizzes, media, backgrounds, snapshots] = await Promise.all([
    storage.measure(DATA_LAYOUT.quizzes),
    storage.measure(DATA_LAYOUT.media),
    storage.measure(DATA_LAYOUT.backgrounds),
    storage.measure(DATA_LAYOUT.sessionQuiz),
  ]);
  return {
    quizzes,
    media,
    backgrounds,
    snapshots,
    totalFiles: quizzes.files + media.files + backgrounds.files + snapshots.files,
    totalBytes: quizzes.bytes + media.bytes + backgrounds.bytes + snapshots.bytes,
  };
}

/** Megabytes with the locale decimal separator: whole above 10, one decimal below. */
export function fmtMegabytes(megabytes: number): string {
  const digits = megabytes >= 10 ? 0 : 1;
  return fmtNumber(megabytes, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Compact size label (KB / MB) in the current language. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return t("unit.zeroKb");
  if (bytes < 1024 * 1024) return t("unit.kb", { bytes: Math.max(1, Math.round(bytes / 1024)) });
  const megabytes = bytes / (1024 * 1024);
  return t("unit.mb", { value: fmtMegabytes(megabytes) });
}
