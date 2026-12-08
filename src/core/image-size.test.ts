import { describe, expect, test } from "bun:test";
import { headerSizeAllowed, readImageSize } from "./image-size";

const bytes = (...v: number[]): Uint8Array => new Uint8Array(v);
const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const be32 = (n: number): number[] => [
  (n >>> 24) & 255,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const zeros = (n: number): number[] => Array.from({ length: n }, () => 0);
const le16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const le24 = (n: number): number[] => [...le16(n), (n >>> 16) & 255];

const png = (w: number, h: number): Uint8Array =>
  bytes(
    0x89,
    ...text("PNG\r\n"),
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    ...text("IHDR"),
    ...be32(w),
    ...be32(h),
    8,
    6,
    0,
    0,
    0,
  );
const jpeg = (w: number, h: number): Uint8Array =>
  bytes(
    0xff,
    0xd8,
    0xff,
    0xe0,
    0,
    4,
    0,
    0,
    0xff,
    0xc0,
    0,
    11,
    8,
    h >> 8,
    h & 255,
    w >> 8,
    w & 255,
    1,
    1,
    0x11,
    0,
  );
const riff = (...chunk: number[]): Uint8Array =>
  bytes(...text("RIFF"), 0, 0, 0, 0, ...text("WEBP"), ...chunk, ...zeros(20));

describe("readImageSize", () => {
  test("reads PNG, JPEG, GIF and BMP headers", () => {
    expect(readImageSize(png(50000, 50000))).toEqual({ width: 50000, height: 50000 });
    expect(readImageSize(jpeg(640, 480))).toEqual({ width: 640, height: 480 });
    expect(readImageSize(bytes(...text("GIF89a"), ...le16(300), ...le16(200), 0, 0))).toEqual({
      width: 300,
      height: 200,
    });
    const bmp = bytes(
      ...text("BM"),
      ...zeros(12),
      40,
      0,
      0,
      0,
      ...le16(20),
      0,
      0,
      ...le16(30),
      0,
      0,
      ...zeros(8),
    );
    expect(readImageSize(bmp)).toEqual({ width: 20, height: 30 });
  });

  test("reads the three WebP flavours", () => {
    expect(
      readImageSize(riff(...text("VP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(99), ...le24(49))),
    ).toEqual({
      width: 100,
      height: 50,
    });
    const bits = (63 | (31 << 14)) >>> 0;
    expect(
      readImageSize(
        riff(
          ...text("VP8L"),
          5,
          0,
          0,
          0,
          0x2f,
          bits & 255,
          (bits >>> 8) & 255,
          (bits >>> 16) & 255,
          bits >>> 24,
        ),
      ),
    ).toEqual({ width: 64, height: 32 });
    expect(
      readImageSize(
        riff(...text("VP8 "), 10, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(320), ...le16(240)),
      ),
    ).toEqual({ width: 320, height: 240 });
  });

  test("returns null for truncated or unknown data", () => {
    expect(readImageSize(png(1, 1).slice(0, 20))).toBeNull();
    expect(readImageSize(jpeg(1, 1).slice(0, 14))).toBeNull();
    expect(readImageSize(bytes(0xff, 0xd8))).toBeNull();
    expect(readImageSize(riff(...text("VP8X")).slice(0, 20))).toBeNull();
    expect(readImageSize(bytes())).toBeNull();
    expect(readImageSize(bytes(1, 2, 3, 4))).toBeNull();
  });
});

describe("headerSizeAllowed", () => {
  test("accepts within limits and rejects huge, zero or unreadable", () => {
    expect(headerSizeAllowed(png(8192, 1))).toBe(true);
    expect(headerSizeAllowed(png(8193, 1))).toBe(false);
    expect(headerSizeAllowed(png(50000, 50000))).toBe(false);
    expect(headerSizeAllowed(png(0, 10))).toBe(false);
    expect(headerSizeAllowed(jpeg(60000, 10))).toBe(false);
    expect(headerSizeAllowed(bytes(1, 2, 3))).toBe(false);
  });
});
