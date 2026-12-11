import { MAX_DECODE_EDGE, readImageSize } from "../../src/core/image-size";
import { LIMITS } from "../protocol";

/**
 * Public image pipeline (Addendum 7): BUILT, NOT ACTIVATED. Nothing calls it while `PUBLIC_MEDIA=0`
 * (publish answers MEDIA_NOT_ALLOWED). Order: sniff by BYTES (never by name or content-type), size
 * and pixel limits from the header BEFORE any decode, decode + re-encode through an injected port
 * (re-encoding is what strips EXIF/XMP/ICC, trailing polyglot bytes and animation), then the same
 * checks on the output. Anything that fails after the sniff is `quarantine`, not a silent drop: the
 * caller keeps the listing out of public view (`review`) for a moderator.
 */
export type ImageType = "png" | "jpeg" | "webp";
export const MAX_PIXELS = 16_000_000;

export function sniffImage(b: Uint8Array): ImageType | null {
  const at = (i: number, s: string): boolean =>
    [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b.length > 12 && b[0] === 0x89 && at(1, "PNG\r\n\x1a\n")) return "png";
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length > 12 && at(0, "RIFF") && at(8, "WEBP")) return "webp";
  return null;
}

/** Decodes and re-encodes (e.g. an Images binding or wasm codec). Absent on Workers Free: sanitising then refuses. */
export type Reencoder = (bytes: Uint8Array, type: ImageType) => Promise<Uint8Array | null>;

export type Sanitized =
  | { ok: true; bytes: Uint8Array; type: ImageType; width: number; height: number }
  | { ok: false; verdict: "reject" | "quarantine"; reason: string };

const limitsOk = (b: Uint8Array): { width: number; height: number } | null => {
  if (b.length === 0 || b.length > LIMITS.mediaBytes) return null;
  const size = readImageSize(b);
  if (!size || size.width < 1 || size.height < 1) return null;
  if (
    size.width > MAX_DECODE_EDGE ||
    size.height > MAX_DECODE_EDGE ||
    size.width * size.height > MAX_PIXELS
  )
    return null;
  return size;
};

export async function sanitizeImage(
  input: Uint8Array,
  reencode: Reencoder | null,
): Promise<Sanitized> {
  const type = sniffImage(input);
  if (!type) return { ok: false, verdict: "reject", reason: "not_an_image" };
  if (!limitsOk(input)) return { ok: false, verdict: "reject", reason: "limits" };
  if (!reencode) return { ok: false, verdict: "quarantine", reason: "no_reencoder" };
  let out: Uint8Array | null = null;
  try {
    out = await reencode(input, type);
  } catch {
    out = null;
  }
  if (!out) return { ok: false, verdict: "quarantine", reason: "decode_failed" };
  const outType = sniffImage(out);
  const size = limitsOk(out);
  if (!outType || !size) return { ok: false, verdict: "quarantine", reason: "output_invalid" };
  return { ok: true, bytes: out, type: outType, ...size };
}

/** The public object name: content-addressed from the SANITISED bytes (matches `MediaName`). */
export async function publicMediaName(bytes: Uint8Array, type: ImageType): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return `${[...new Uint8Array(d)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}.${type === "jpeg" ? "jpg" : type}`;
}
