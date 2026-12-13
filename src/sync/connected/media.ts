import { textOnly } from "../../services/text-only";
import type { SyncApi } from "../../contracts/library";
import type { Quiz } from "../../contracts/quiz";
import { DATA_LAYOUT, type StorageAdapter } from "../../contracts/storage";
import { makeId } from "../../core/ids";
import { sha256Hex } from "../../services/media";
import { apiBase } from "./config";

/** Where a connected room's inline images come from: `null` = not shown (the placeholder stays). */
export type MediaSource = (file: string) => Promise<Blob | null>;

/**
 * Images of a connected room (design 2026-12-10 section 4.6). The device token is the credential,
 * sent as a header on a same-origin `fetch`; there is no URL credential and no bucket URL. The
 * answer is a `Blob` the caller shows as a `blob:` URL (`img-src` already allows it). The Room
 * serves only what this device's view currently shows, so a refused image (an answer before the
 * reveal, a rate cap) is `null` and is NOT remembered: the next mount asks again. A good image is
 * remembered for the life of the page, so a re-render never costs a request.
 */
type Fetcher = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

export function createMediaSource(
  roomId: string,
  token: string,
  fetcher: Fetcher = (url, init) => fetch(url, init),
): MediaSource {
  const cache = new Map<string, Promise<Blob | null>>();
  const load = async (file: string): Promise<Blob | null> => {
    try {
      const response = await fetcher(
        `${apiBase()}/api/rooms/${encodeURIComponent(roomId)}/media/${encodeURIComponent(file)}`,
        { headers: { "x-device-token": token } },
      );
      if (!response.ok) return null;
      const blob = await response.blob();
      // Never trust the type blindly: only an image is ever turned into a blob: URL.
      return blob.type.startsWith("image/") ? blob : null;
    } catch {
      return null;
    }
  };
  return (file) => {
    const known = cache.get(file);
    if (known) return known;
    const pending = load(file).then((blob) => {
      if (!blob) cache.delete(file);
      return blob;
    });
    cache.set(file, pending);
    return pending;
  };
}

/**
 * MEDIA_MISSING step of a room create: send the missing images from this device to the owner's
 * library pool (its quota and validation apply server side) so the SAME create can be retried.
 * False when a file is not on this device or the library refuses it; the caller then keeps the
 * pending create (same key) and shows the error.
 */
export async function uploadMissingMedia(
  api: Pick<SyncApi, "putMedia">,
  storage: StorageAdapter,
  quiz: Pick<Quiz, "id">,
  missing: string[],
): Promise<boolean> {
  if (textOnly) return false;
  for (const name of missing) {
    const bytes = await storage.readBytes(`${DATA_LAYOUT.media}/${makeId(quiz.id)}/${name}`);
    if (!bytes) return false;
    if (!(await api.putMedia(name, bytes, await sha256Hex(bytes))).ok) return false;
  }
  return true;
}
