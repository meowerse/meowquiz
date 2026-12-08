import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { encodeImage, sha256Hex } from "./media";
import { t } from "../i18n";

function mimeFor(file: string): string {
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  return "image/webp";
}

/** Imports a stage wallpaper into `backgrounds/` with content-addressed dedupe. */
export async function importBackground(storage: StorageAdapter, file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error(t("err.pickImage"));
  const { bytes, ext } = await encodeImage(file);
  const hash = await sha256Hex(bytes);
  const name = `${hash.slice(0, 24)}.${ext}`;
  const path = `${DATA_LAYOUT.backgrounds}/${name}`;
  if ((await storage.readBytes(path)) === null) {
    await storage.writeBytesAtomic(path, bytes);
  }
  return name;
}

export async function readBackgroundBlob(
  storage: StorageAdapter,
  name: string,
): Promise<Blob | null> {
  if (!name) return null;
  const bytes = await storage.readBytes(`${DATA_LAYOUT.backgrounds}/${name}`);
  if (!bytes) return null;
  return new Blob([bytes.slice().buffer], { type: mimeFor(name) });
}

/**
 * Applies the wallpaper through CSS variables consumed by `body::before`.
 * The dim overlay keeps text and hairlines readable (the Quiet Stage scrim).
 */
export function applyBackgroundVars(url: string | null, dim: number): void {
  const root = document.documentElement;
  root.style.setProperty("--bg-image", url ? `url("${url}")` : "none");
  root.style.setProperty("--bg-image-opacity", url ? "1" : "0");
  root.style.setProperty("--bg-dim", String(dim));
}
