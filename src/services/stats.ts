import { DATA_LAYOUT, type StorageAdapter, type StorageMeasure } from "../contracts/storage";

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
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 КБ";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  const megabytes = bytes / (1024 * 1024);
  return `${megabytes >= 10 ? Math.round(megabytes) : megabytes.toFixed(1)} МБ`;
}
