import { describe, expect, test } from "bun:test";
import { DATA_LAYOUT } from "../../contracts/storage";
import { makeId } from "../../core/ids";
import { MemoryStorage } from "../../services/memory";
import { createMediaSource, uploadMissingMedia } from "./media";

const NAME = `${"a".repeat(24)}.webp`;
const png = (type = "image/webp"): Response =>
  new Response(new Blob([new Uint8Array([1, 2, 3])], { type }), {
    headers: { "content-type": type },
  });

function fake(answers: (Response | Error)[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetcher = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next ?? new Response(null, { status: 404 });
  };
  return { calls, fetcher };
}

describe("connected media source", () => {
  test("asks the room route with the device token header only (no query, no credential in the URL)", async () => {
    const f = fake([png()]);
    const blob = await createMediaSource("room 1", "tok", f.fetcher)(NAME);
    expect(blob?.type).toBe("image/webp");
    expect(f.calls).toEqual([
      { url: `/api/rooms/room%201/media/${NAME}`, headers: { "x-device-token": "tok" } },
    ]);
  });

  test("a good image is fetched once per page", async () => {
    const f = fake([png()]);
    const source = createMediaSource("r", "tok", f.fetcher);
    const [a, b] = await Promise.all([source(NAME), source(NAME)]);
    expect(a).toBe(b);
    await source(NAME);
    expect(f.calls).toHaveLength(1);
  });

  test("a refusal, a network failure and a non-image are null and are asked again next time", async () => {
    const f = fake([
      new Response("{}", { status: 403 }),
      new Error("offline"),
      new Response(new Blob(["<html>"], { type: "text/html" })),
      png(),
    ]);
    const source = createMediaSource("r", "tok", f.fetcher);
    expect(await source(NAME)).toBeNull(); // answer before reveal
    expect(await source(NAME)).toBeNull();
    expect(await source(NAME)).toBeNull(); // not an image
    expect((await source(NAME))?.type).toBe("image/webp"); // after the reveal
    expect(f.calls).toHaveLength(4);
  });
});

const put = (ok: boolean) => {
  const calls: { name: string; size: number; sha: string }[] = [];
  return {
    calls,
    api: {
      putMedia: async (name: string, bytes: Uint8Array, sha: string) => {
        calls.push({ name, size: bytes.byteLength, sha });
        return ok
          ? { ok: true as const, value: { created: true } }
          : { ok: false as const, status: 413, code: "QUOTA" as const };
      },
    },
  };
};
describe("uploadMissingMedia", () => {
  const quiz = { id: "q1" };
  const seed = async (s: MemoryStorage) =>
    s.writeBytesAtomic(
      `${DATA_LAYOUT.media}/${makeId(quiz.id)}/${NAME}`,
      new Uint8Array([1, 2, 3]),
    );

  test("uploads each missing file from the device with its sha-256", async () => {
    const s = new MemoryStorage();
    await seed(s);
    const p = put(true);
    expect(await uploadMissingMedia(p.api, s, quiz, [NAME])).toBe(true);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]?.sha).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a file not on this device, or a library refusal (quota), stops and reports false", async () => {
    const s = new MemoryStorage();
    const none = put(true);
    expect(await uploadMissingMedia(none.api, s, quiz, [NAME])).toBe(false);
    expect(none.calls).toHaveLength(0);
    await seed(s);
    expect(await uploadMissingMedia(put(false).api, s, quiz, [NAME])).toBe(false);
  });
});
