import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { makeId } from "../core/ids";

export const MAX_MEDIA_EDGE = 2560;

export interface ImportedImage {
  file: string;
  token: string;
  path: string;
}

function extensionFor(type: string): string {
  if (type === "image/png") return "png";
  if (type === "image/jpeg") return "jpg";
  return "webp";
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export async function encodeImage(file: File): Promise<{ bytes: Uint8Array; ext: string }> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_MEDIA_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas недоступен");
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
    return { bytes: new Uint8Array(await blob.arrayBuffer()), ext: "webp" };
  } catch {
    // Older engines without OffscreenCanvas keep the original bytes.
    return { bytes: new Uint8Array(await file.arrayBuffer()), ext: extensionFor(file.type) };
  }
}

/** Downscales to <=2560 px, encodes WebP, dedupes by SHA-256. */
export async function importImage(
  storage: StorageAdapter,
  quizId: string,
  file: File,
): Promise<ImportedImage> {
  if (!file.type.startsWith("image/")) throw new Error("Выберите файл изображения");
  const { bytes, ext } = await encodeImage(file);
  const hash = await sha256Hex(bytes);
  const name = `${hash.slice(0, 24)}.${ext}`;
  const path = `${DATA_LAYOUT.media}/${makeId(quizId)}/${name}`;
  if ((await storage.readBytes(path)) === null) {
    await storage.writeBytesAtomic(path, bytes);
  }
  return { file: name, token: `[[img:${name}|m]]`, path };
}

function mimeFor(file: string): string {
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  return "image/webp";
}

export async function readMediaBlob(
  storage: StorageAdapter,
  quizId: string,
  file: string,
): Promise<Blob | null> {
  const bytes = await storage.readBytes(`${DATA_LAYOUT.media}/${makeId(quizId)}/${file}`);
  if (!bytes) return null;
  return new Blob([bytes.slice().buffer], { type: mimeFor(file) });
}
