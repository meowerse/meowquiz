import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { makeId } from "../core/ids";
import { headerSizeAllowed, MAX_DECODE_EDGE } from "../core/image-size";
import { MAX_VIDEO_BYTES, sniffVideo, validVideo } from "../core/video";
import { t } from "../i18n";

export const MAX_MEDIA_EDGE = 2560;
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp"]);

export type ImageSize = "s" | "m" | "l";

export interface ImportedImage {
  file: string;
  token: string;
  path: string;
  /** This call created the file; an identical one may already have been there. */
  written: boolean;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function canvasBlob(bitmap: ImageBitmap, width: number, height: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("err.canvasUnavailable"));
    context.drawImage(bitmap, 0, 0, width, height);
    return canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("err.canvasUnavailable"));
  context.drawImage(bitmap, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.9),
  );
  if (!blob) throw new Error(t("err.webpEncodeLower"));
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
    throw new Error(t("err.imageFileSize"));
  }
  if (!ALLOWED_TYPES.has(file.type)) {
    throw new Error(t("err.imageFormats"));
  }
  // Header first: a tiny file can declare 50000x50000 and crash the tab on decode.
  if (!headerSizeAllowed(new Uint8Array(await file.arrayBuffer()))) {
    throw new Error(t("err.imageDimensions"));
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(t("err.imageUnreadable"));
  }
  try {
    const maxEdge = Math.max(bitmap.width, bitmap.height);
    if (bitmap.width < 1 || bitmap.height < 1 || maxEdge > MAX_DECODE_EDGE) {
      throw new Error(t("err.imageDimensions"));
    }
    const scale = Math.min(1, MAX_MEDIA_EDGE / maxEdge);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const blob = await canvasBlob(bitmap, width, height);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!isWebp(bytes)) throw new Error(t("err.webpEncode"));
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
  size: ImageSize = "m",
): Promise<ImportedImage> {
  if (!file.type.startsWith("image/")) throw new Error(t("err.pickImage"));
  const { bytes, ext } = await encodeImage(file);
  const hash = await sha256Hex(bytes);
  const name = `${hash.slice(0, 24)}.${ext}`;
  const path = `${DATA_LAYOUT.media}/${makeId(quizId)}/${name}`;
  const written = (await storage.readBytes(path)) === null;
  if (written) await storage.writeBytesAtomic(path, bytes);
  return { file: name, token: `[[img:${name}|${size}]]`, path, written };
}

/**
 * Longest side of the picture in px, or 0 when the browser cannot actually play it (e.g. HEVC
 * where unsupported).
 */
export async function canPlayVideo(blob: Blob): Promise<number> {
  const video = document.createElement("video");
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise<number>((resolve) => {
      const timer = setTimeout(() => resolve(0), 15_000);
      const done = (edge: number): void => {
        clearTimeout(timer);
        resolve(edge);
      };
      // videoWidth 0 = the audio decoded but the picture cannot.
      video.addEventListener("loadedmetadata", () =>
        done(video.videoWidth > 0 ? Math.max(video.videoWidth, video.videoHeight) : 0),
      );
      video.addEventListener("error", () => done(0));
      video.preload = "metadata";
      video.src = url;
    });
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** A falsy answer is unplayable; a number is the longest side, checked against `limits.edge`. */
export type VideoProbe = (blob: Blob) => Promise<boolean | number>;

/** Limits for a new background video. Imports and restores keep the general video limits. */
export const BACKGROUND_VIDEO = { bytes: 50 * 1024 * 1024, edge: 3840 };

/** Stores an MP4/WebM as is (no transcoding) in `dir`, deduped by SHA-256. */
export async function storeVideo(
  storage: StorageAdapter,
  dir: string,
  file: File,
  playable: VideoProbe = canPlayVideo,
  limits?: { bytes: number; edge: number },
): Promise<ImportedImage> {
  if (file.size < 1 || file.size > (limits?.bytes ?? MAX_VIDEO_BYTES)) {
    throw new Error(t(limits ? "err.backgroundVideoSize" : "err.videoSize"));
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const ext = sniffVideo(bytes);
  if (!ext) throw new Error(t("err.videoFormat"));
  const probed = await playable(new Blob([bytes], { type: `video/${ext}` }));
  if (!probed) throw new Error(t("err.videoUnplayable"));
  if (limits && typeof probed === "number" && probed > limits.edge) {
    throw new Error(t("err.videoDimensions"));
  }
  const hash = await sha256Hex(bytes);
  const name = `${hash.slice(0, 24)}.${ext}`;
  const path = `${dir}/${name}`;
  const written = (await storage.readBytes(path)) === null;
  if (written) await storage.writeBytesAtomic(path, bytes);
  return { file: name, token: `[[video:${name}]]`, path, written };
}

/** Stores a video in the quiz's media folder. */
export async function importVideo(
  storage: StorageAdapter,
  quizId: string,
  file: File,
  playable?: VideoProbe,
  limits?: { bytes: number; edge: number },
): Promise<ImportedImage> {
  return storeVideo(storage, `${DATA_LAYOUT.media}/${makeId(quizId)}`, file, playable, limits);
}

/**
 * Copies already-processed media (the app background) into a quiz's folder without re-encoding.
 * Returns the bare file name.
 */
export async function storeMediaCopy(
  storage: StorageAdapter,
  quizId: string,
  blob: Blob,
  ext: string,
): Promise<string> {
  const suffix = ext.toLowerCase();
  if (!/^(webp|png|jpg|jpeg|mp4|webm)$/.test(suffix)) throw new Error(t("err.pickBackground"));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const name = `${(await sha256Hex(bytes)).slice(0, 24)}.${suffix}`;
  // Never store a video that bundle import or restore would refuse.
  if ((suffix === "mp4" || suffix === "webm") && !validVideo(name, bytes)) {
    throw new Error(t("err.videoCorrupt", { file: name }));
  }
  const path = `${DATA_LAYOUT.media}/${makeId(quizId)}/${name}`;
  if ((await storage.readBytes(path)) === null) await storage.writeBytesAtomic(path, bytes);
  return name;
}

export function mimeFor(file: string): string {
  if (file.endsWith(".mp4")) return "video/mp4";
  if (file.endsWith(".webm")) return "video/webm";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  return "image/webp";
}

interface CachedMedia {
  blob: Blob;
  bytes: number;
}

const CACHE_LIMIT = 48 * 1024 * 1024;
const caches = new WeakMap<StorageAdapter, { entries: Map<string, CachedMedia>; bytes: number }>();

/** Drops every cached blob for a storage root; call after a quiz is rewritten. */
export function clearMediaCache(storage: StorageAdapter): void {
  caches.delete(storage);
}

/**
 * Content-addressed media is immutable, so blobs can be reused while a quiz is
 * open. A per-storage LRU keeps repeated question switches off the disk without
 * leaking memory across adapters.
 */
export async function readMediaBlob(
  storage: StorageAdapter,
  quizId: string,
  file: string,
): Promise<Blob | null> {
  const key = `${makeId(quizId)}/${file}`;
  let cache = caches.get(storage);
  if (!cache) {
    cache = { entries: new Map(), bytes: 0 };
    caches.set(storage, cache);
  }
  const hit = cache.entries.get(key);
  if (hit) {
    // Refresh recency: Maps preserve insertion order.
    cache.entries.delete(key);
    cache.entries.set(key, hit);
    return hit.blob;
  }
  const bytes = await storage.readBytes(`${DATA_LAYOUT.media}/${key}`);
  if (!bytes) return null;
  const type = mimeFor(file);
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type });
  // Videos are too big to keep after their question closes.
  if (type.startsWith("video/")) return blob;
  cache.entries.set(key, { blob, bytes: bytes.byteLength });
  cache.bytes += bytes.byteLength;
  while (cache.bytes > CACHE_LIMIT && cache.entries.size > 1) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    const evicted = cache.entries.get(oldest);
    cache.entries.delete(oldest);
    cache.bytes -= evicted?.bytes ?? 0;
  }
  return blob;
}
