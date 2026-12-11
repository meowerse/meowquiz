import { describe, expect, test } from "bun:test";
import { publicMediaName, sanitizeImage, sniffImage } from "./media";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
const polyglot = Uint8Array.from([
  ...PNG,
  ...new TextEncoder().encode("PK\x03\x04<?php evil ?>Exif"),
]);
const reencode = async (b: Uint8Array) => b.slice(0, PNG.length); // a codec that drops trailing bytes and metadata

describe("public image pipeline (built, not activated)", () => {
  test("type is decided by bytes, not by name", () => {
    expect(sniffImage(PNG)).toBe("png");
    expect(sniffImage(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("GIF89a......."))).toBeNull();
  });
  test("polyglot trailing bytes are removed by the re-encode; the name comes from the clean bytes", async () => {
    const r = await sanitizeImage(polyglot, reencode);
    expect(r).toMatchObject({ ok: true, type: "png", width: 1, height: 1 });
    if (!r.ok) throw new Error();
    expect(new TextDecoder("latin1").decode(r.bytes)).not.toContain("PK");
    expect(await publicMediaName(r.bytes, r.type)).toMatch(/^[0-9a-f]{24}\.png$/);
  });
  test("limits run before decode; a codec failure or bad output is quarantine; no codec is quarantine", async () => {
    const huge = PNG.slice();
    new DataView(huge.buffer).setUint32(16, 100_000); // width in IHDR
    expect(await sanitizeImage(huge, reencode)).toMatchObject({
      ok: false,
      verdict: "reject",
      reason: "limits",
    });
    expect(await sanitizeImage(new Uint8Array(5 * 1024 * 1024).fill(0x89), reencode)).toMatchObject(
      { ok: false, verdict: "reject" },
    );
    expect(await sanitizeImage(PNG, null)).toMatchObject({ ok: false, verdict: "quarantine" });
    expect(await sanitizeImage(PNG, async () => null)).toMatchObject({
      ok: false,
      verdict: "quarantine",
    });
    expect(await sanitizeImage(PNG, async () => new Uint8Array([1, 2, 3]))).toMatchObject({
      ok: false,
      verdict: "quarantine",
    });
    expect(
      await sanitizeImage(PNG, async () => {
        throw new Error("wasm trap");
      }),
    ).toMatchObject({ ok: false, verdict: "quarantine" });
  });
});
