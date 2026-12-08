/** Longest edge we ever let the browser decode (a 50000x50000 PNG header is a few bytes). */
export const MAX_DECODE_EDGE = 8192;

export interface PixelSize {
  width: number;
  height: number;
}

const ascii = (bytes: Uint8Array, start: number, text: string): boolean =>
  bytes.length >= start + text.length &&
  [...text].every((c, i) => bytes[start + i] === c.charCodeAt(0));
const u16be = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u16le = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, at: number): number => u16le(b, at) | ((b[at + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, at: number): number => u16be(b, at) * 65536 + u16be(b, at + 2);
const i32le = (b: Uint8Array, at: number): number =>
  (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24) | 0;

function jpegSize(b: Uint8Array): PixelSize | null {
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = u16be(b, at + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return at + 9 <= b.length ? { height: u16be(b, at + 5), width: u16be(b, at + 7) } : null;
    }
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

function webpSize(b: Uint8Array): PixelSize | null {
  if (b.length < 30) return null;
  if (ascii(b, 12, "VP8X")) return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  if (ascii(b, 12, "VP8L") && b[20] === 0x2f) {
    const bits = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (ascii(b, 12, "VP8 ") && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  return null;
}

/**
 * Reads width/height from the PNG/JPEG/WebP/GIF/BMP header without decoding.
 * Returns null for anything unrecognised or truncated, so callers fail closed.
 */
export function readImageSize(b: Uint8Array): PixelSize | null {
  if (b.length >= 24 && ascii(b, 1, "PNG") && ascii(b, 12, "IHDR") && b[0] === 0x89) {
    return { width: u32be(b, 16), height: u32be(b, 20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) return jpegSize(b);
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return webpSize(b);
  if ((ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")) && b.length >= 10) {
    return { width: u16le(b, 6), height: u16le(b, 8) };
  }
  if (ascii(b, 0, "BM") && b.length >= 26) {
    if (i32le(b, 14) === 12) return { width: u16le(b, 18), height: u16le(b, 20) };
    return { width: Math.abs(i32le(b, 18)), height: Math.abs(i32le(b, 22)) };
  }
  return null;
}

/** True only when the header is readable and both edges are within 1..MAX_DECODE_EDGE. */
export function headerSizeAllowed(bytes: Uint8Array): boolean {
  const size = readImageSize(bytes);
  if (!size) return false;
  const { width, height } = size;
  return width >= 1 && height >= 1 && width <= MAX_DECODE_EDGE && height <= MAX_DECODE_EDGE;
}
