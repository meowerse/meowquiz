import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import {
  BACKGROUND_VIDEO,
  encodeImage,
  mimeFor,
  sha256Hex,
  storeVideo,
  type VideoProbe,
} from "./media";
import { parseStageRef } from "../core/appearance";
import { sniffVideo } from "../core/video";
import { t } from "../i18n";

/** Imports a stage background (image or video) into `backgrounds/`; returns the bare name. */
export async function importBackground(
  storage: StorageAdapter,
  file: File,
  playable?: VideoProbe,
): Promise<string> {
  if (!file.type.startsWith("image/")) {
    // By content: a dropped video may arrive without a MIME type.
    if (!sniffVideo(new Uint8Array(await file.slice(0, 12).arrayBuffer()))) {
      throw new Error(t("err.pickBackground"));
    }
    const video = await storeVideo(
      storage,
      DATA_LAYOUT.backgrounds,
      file,
      playable,
      BACKGROUND_VIDEO,
    );
    return video.file;
  }
  const { bytes, ext } = await encodeImage(file);
  const hash = await sha256Hex(bytes);
  const name = `${hash.slice(0, 24)}.${ext}`;
  const path = `${DATA_LAYOUT.backgrounds}/${name}`;
  if ((await storage.readBytes(path)) === null) {
    await storage.writeBytesAtomic(path, bytes);
  }
  return name;
}

/** Reads what a `parseStageRef` value names; null when refused or missing. */
export async function readStageBlob(
  storage: StorageAdapter,
  ref: string,
): Promise<{ blob: Blob; video: boolean } | null> {
  const stage = parseStageRef(ref);
  if (!stage) return null;
  const bytes = await storage.readBytes(stage.path);
  if (!bytes) return null;
  return {
    // A Blob copies the view itself: no second copy of a 50 MB video first.
    blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeFor(stage.path) }),
    video: stage.video,
  };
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
