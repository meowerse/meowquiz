import { afterEach, expect, spyOn, test } from "bun:test";
import { contentHash } from "../core/content-hash";
import { openPublic, publicApi, PublicError } from "./public-api";
import { availableActions } from "../ui/screens/public-mod";

const pid = "p_" + "a".repeat(32);
const doc = {
  schema: 2,
  title: "Orbit",
  version: "1",
  themes: [
    { name: "Stars", questions: [{ type: "text" as const, text: "Nearest star?", answer: "Sun" }] },
  ],
};
const calls: { url: string; init: RequestInit }[] = [];
const mockFetch = () => spyOn(globalThis, "fetch");
let mocked: ReturnType<typeof mockFetch> | undefined;
function reply(data: unknown, status = 200) {
  mocked ??= mockFetch();
  mocked.mockImplementation((async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return Response.json(data, { status });
  }) as typeof fetch);
}
afterEach(() => {
  mocked?.mockRestore();
  mocked = undefined;
  calls.length = 0;
});
test("discover omits empty filters and credentials, search encodes the query and cursor", async () => {
  reply({ items: [], next: null });
  await publicApi.discover({ category: "", language: "", q: "" });
  await publicApi.discover({ category: "science", language: "en", q: "A & B" }, "1." + pid);
  expect(calls[0]?.url).toEndWith("/discover?");
  expect(calls[1]?.url).toEndWith("/search?category=science&language=en&q=A+%26+B&cursor=1." + pid);
  expect(calls.every((c) => c.init.credentials === "omit" && c.init.method === "GET")).toBe(true);
});
test("open uses anonymous CSRF POST and preserves canonical document", async () => {
  const opened = { pid, ver: 1, doc, hash: await contentHash(doc), media: [] };
  reply(opened);
  expect(await openPublic(pid, "play")).toEqual(opened);
  expect(calls[0]?.init).toMatchObject({
    credentials: "omit",
    method: "POST",
    headers: { "x-mq-csrf": "1" },
    body: '{"intent":"play"}',
  });
  expect(calls[0]?.url).toEndWith("/p/" + pid + "/open");
});
test("malformed links never become request paths", async () => {
  reply({});
  await expect(openPublic("../mine", "play")).rejects.toThrow("NOT_FOUND");
  expect(calls).toHaveLength(0);
});
test("open refuses tampered or media-bearing snapshots", async () => {
  const valid = { pid, ver: 1, doc, hash: await contentHash(doc), media: [] };
  for (const change of [{ pid: "wrong" }, { hash: "bad" }, { media: ["a.jpg"] }, { ver: 0 }]) {
    reply({ ...valid, ...change });
    await expect(openPublic(pid, "copy")).rejects.toThrow("QUIZ_INVALID");
  }
});
test("publish and version carry only the selected revision and signed-in CSRF credentials", async () => {
  reply({});
  const source = { uid: "q_" + "a".repeat(32), rev: 7, hash: "f".repeat(64), title: "Orbit" };
  await publicApi.publish(source, {
    credit: null,
    visibility: "unlisted",
    category: "science",
    language: "en",
  });
  await publicApi.version(pid, source);
  expect(calls[0]?.init.credentials).toBe("same-origin");
  expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
    ...source,
    ack: true,
    credit: null,
  });
  expect(calls[1]?.url).toEndWith("/mine/" + pid + "/versions");
  expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ rev: 7, hash: source.hash });
});
test("public errors do not expose response details", async () => {
  reply({ code: "FRESH_AUTH_REQUIRED", detail: "redacted" }, 401);
  await expect(publicApi.act(pid, "takedown", "other", "")).rejects.toEqual(
    new PublicError("FRESH_AUTH_REQUIRED"),
  );
});
const actions = (
  state: "unpublished" | "removed",
  admin: boolean,
  hold = false,
  appeal: string | null = null,
) => availableActions({ listing: { state, hold }, appeal }, admin);
test("moderation respects withdrawal, pending appeals and admin-only holds", () => {
  expect(actions("unpublished", false)).toEqual(["dismiss", "takedown", "deny_content"]);
  expect(actions("removed", false)).toEqual(["deny_content", "reinstate"]);
  expect(actions("removed", true, true, "appeal")).toEqual([
    "deny_content",
    "uphold",
    "release",
    "ban_publisher",
    "unban_publisher",
  ]);
});

test("a malformed preview fails without rendering arbitrary fields", async () => {
  reply({ pid, title: "Orbit", category: "science", themes: [null] });
  await expect(publicApi.preview(pid)).rejects.toThrow("NOT_FOUND");
});

test("only the plain allowlist gate can retry with a session, never a missing listing", async () => {
  const opened = { pid, ver: 1, doc, hash: await contentHash(doc), media: [] };
  reply(opened);
  mocked?.mockResolvedValueOnce(new Response("Not found", { status: 404 }));
  expect(await openPublic(pid, "play")).toEqual(opened);
  expect(calls[0]?.init.credentials).toBe("same-origin");
  reply({ code: "NOT_FOUND" }, 404);
  await expect(publicApi.preview(pid)).rejects.toThrow("NOT_FOUND");
  expect(calls.map((c) => c.init.credentials)).toEqual(["same-origin", "omit"]);
});

test("open accepts a canonical schema-3 multiple-correct document and rejects invalid sets", async () => {
  const multi = {
    schema: 3,
    title: "Multi",
    version: "1",
    themes: [
      {
        name: "T",
        questions: [
          { type: "multi" as const, text: "Q", options: ["a", "b", "c"], correct: [0, 2] },
        ],
      },
    ],
  };
  reply({ pid, ver: 1, doc: multi, hash: await contentHash(multi), media: [] });
  const opened = await openPublic(pid, "play");
  expect(opened.doc).toEqual(multi);
  const bad = {
    ...multi,
    themes: [
      {
        name: "T",
        questions: [{ type: "multi" as const, text: "Q", options: ["a", "b"], correct: [0, 0] }],
      },
    ],
  };
  reply({ pid, ver: 1, doc: bad, hash: await contentHash(bad), media: [] });
  await expect(openPublic(pid, "play")).rejects.toThrow("QUIZ_INVALID");
});
