import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { makeId } from "../core/ids";

export const MAX_MEDIA_EDGE = 2560;
const MAX_DECODE_EDGE = 8192;
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp"]);

export interface ImportedImage {
  file: string;
  token: string;
  path: string;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function canvasBlob(bitmap: ImageBitmap, width: number, height: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas недоступен");
    context.drawImage(bitmap, 0, 0, width, height);
    return canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("canvas недоступен");
  context.drawImage(bitmap, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.9),
  );
  if (!blob) throw new Error("не удалось закодировать WebP");
  return blob;
}

function isWebp(bytes: Uint8Array): boolean {
  const ascii = (start: number, end: number): string =>
    String.fromCharCode(...bytes.slice(start, end));
  return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
}

/** Validates, downscales to <=2560 px and encodes WebP. */
export async function encodeImage(file: File): Promise<{ bytes: Uint8Array; ext: string }> {
  if (file.size < 1 || file.size > MAX_MEDIA_BYTES) {
    throw new Error("Файл должен быть от 1 байта до 16 МБ");
  }
  if (!ALLOWED_TYPES.has(file.type)) {
    throw new Error("Поддерживаются PNG, JPEG, WebP и BMP");
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("Не удалось прочитать изображение");
  }
  try {
    const maxEdge = Math.max(bitmap.width, bitmap.height);
    if (bitmap.width < 1 || bitmap.height < 1 || maxEdge > MAX_DECODE_EDGE) {
      throw new Error("Недопустимый размер изображения");
    }
    const scale = Math.min(1, MAX_MEDIA_EDGE / maxEdge);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const blob = await canvasBlob(bitmap, width, height);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!isWebp(bytes)) throw new Error("Не удалось закодировать WebP");
    return { bytes, ext: "webp" };
  } finally {
    bitmap.close();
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
