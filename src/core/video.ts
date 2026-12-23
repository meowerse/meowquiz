/** Local video files: the only containers accepted, told apart by their bytes. */

export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export const VIDEO_NAME = /^[0-9a-f]{24}\.(mp4|webm)$/;

export function sniffVideo(bytes: Uint8Array): "mp4" | "webm" | null {
  // ISO base media: a `ftyp` box first. WebM: the EBML header.
  if (String.fromCharCode(...bytes.slice(4, 8)) === "ftyp") return "mp4";
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "webm";
  }
  return null;
}

/** A stored or archived video is valid only when name, size and container agree. */
export function validVideo(file: string, bytes: Uint8Array): boolean {
  const ext = VIDEO_NAME.exec(file)?.[1];
  return ext !== undefined && bytes.byteLength <= MAX_VIDEO_BYTES && sniffVideo(bytes) === ext;
}
