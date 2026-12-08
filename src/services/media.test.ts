import { describe, expect, test } from "bun:test";
import { makeId } from "../core/ids";
import { encodeImage, readMediaBlob } from "./media";
import { MemoryStorage } from "./memory";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c,
  0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xfc, 0xff, 0x1f, 0x00,
  0x05, 0xfe, 0x02, 0xf8, 0x9f, 0x9e, 0x5e, 0x35, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

describe("media blob cache", () => {
  test("reuses an immutable blob per storage without crossing adapters", async () => {
    const storage = new MemoryStorage();
    const path = `media/${makeId("Кэш")}/shot.png`;
    await storage.writeBytesAtomic(path, PNG);

    const first = await readMediaBlob(storage, "Кэш", "shot.png");
    expect(first).not.toBeNull();
    expect(first?.type).toBe("image/png");

    // Content-addressed names are immutable: the cached blob survives a read
    // even after the backing file disappears, which proves it came from cache.
    await storage.remove(path);
    const second = await readMediaBlob(storage, "Кэш", "shot.png");
    expect(second).toBe(first);

    const other = new MemoryStorage();
    expect(await readMediaBlob(other, "Кэш", "shot.png")).toBeNull();
  });
});

describe("encodeImage header guard", () => {
  test("rejects a declared 50000x50000 PNG before any decode", async () => {
    const huge = new Uint8Array(PNG);
    huge.set([0, 0, 0xc3, 0x50, 0, 0, 0xc3, 0x50], 16);
    const file = new File([huge], "huge.png", { type: "image/png" });
    await expect(encodeImage(file)).rejects.toThrow("Недопустимый размер");
  });

  test("rejects a truncated header", async () => {
    const file = new File([PNG.slice(0, 12)], "cut.png", { type: "image/png" });
    await expect(encodeImage(file)).rejects.toThrow("Недопустимый размер");
  });
});
