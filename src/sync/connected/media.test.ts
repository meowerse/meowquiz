import { describe, expect, test } from "bun:test";
import { createMediaSource } from "./media";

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
