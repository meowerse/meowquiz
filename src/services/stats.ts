import { DATA_LAYOUT, type StorageAdapter, type StorageMeasure } from "../contracts/storage";
import { t } from "../i18n";

export interface StorageStats {
  quizzes: StorageMeasure;
  media: StorageMeasure;
  backgrounds: StorageMeasure;
  totalFiles: number;
  totalBytes: number;
}

/** File counts and sizes for the settings data panel; parallel and read-only. */
export async function loadStorageStats(storage: StorageAdapter): Promise<StorageStats> {
  const [quizzes, media, backgrounds] = await Promise.all([
    storage.measure(DATA_LAYOUT.quizzes),
    storage.measure(DATA_LAYOUT.media),
    storage.measure(DATA_LAYOUT.backgrounds),
  ]);
  return {
    quizzes,
    media,
    backgrounds,
    totalFiles: quizzes.files + media.files + backgrounds.files,
    totalBytes: quizzes.bytes + media.bytes + backgrounds.bytes,
  };
}

/** Compact Russian size label for the settings panel. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return t("unit.zeroKb");
  if (bytes < 1024 * 1024) return t("unit.kb", { bytes: Math.max(1, Math.round(bytes / 1024)) });
  const megabytes = bytes / (1024 * 1024);
  return t("unit.mb", { toFixed: megabytes >= 10 ? Math.round(megabytes) : megabytes.toFixed(1) });
}
