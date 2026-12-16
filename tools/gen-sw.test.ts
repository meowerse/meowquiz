import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFiles, renderKillWorker, renderWorker, versionOf } from "./gen-sw";

const bytes = (n: number): Uint8Array => new Uint8Array([n]);
const none = new Uint8Array();

test("lists nested files, skipping the worker, host config and dotfiles", () => {
  const dist = mkdtempSync(join(tmpdir(), "mq-sw-"));
  mkdirSync(join(dist, "assets"));
  mkdirSync(join(dist, ".well-known"));
  for (const f of [
    "index.html",
    "sw.js",
    "_headers",
    "_redirects",
    ".assetsignore",
    ".well-known/x",
    "assets/a.js",
  ])
    writeFileSync(join(dist, f), "x");
  expect(listFiles(dist)).toEqual(["/assets/a.js", "/index.html"]);
});

test("version changes with file content, path, _headers and the worker template", () => {
  const files = [{ path: "/a", bytes: bytes(1) }];
  const base = versionOf(files, none, "t");
  expect(versionOf(files, none, "t")).toBe(base);
  expect(versionOf([{ path: "/a", bytes: bytes(2) }], none, "t")).not.toBe(base);
  expect(versionOf([{ path: "/b", bytes: bytes(1) }], none, "t")).not.toBe(base);
  expect(versionOf(files, bytes(9), "t")).not.toBe(base);
  expect(versionOf(files, none, "t2")).not.toBe(base);
});

// A tiny ServiceWorkerGlobalScope fake: runs the generated script and exposes its listeners.
type Handler = (event: Record<string, unknown>) => void;
function load(
  js: string,
  opts: { windows?: number; controlled?: number; responses?: Record<string, Response> } = {},
) {
  const handlers: Record<string, Handler> = {};
  const store = new Map<string, Map<string, Response>>();
  const log = { skip: 0, unregistered: 0, posted: [] as unknown[], deleted: [] as string[] };
  const caches = {
    open: (name: string) => {
      const cache = store.get(name) ?? new Map<string, Response>();
      store.set(name, cache);
      return Promise.resolve({
        put: (path: string, response: Response) => (cache.set(path, response), Promise.resolve()),
        match: (path: string) => Promise.resolve(cache.get(path)),
      });
    },
    keys: () => Promise.resolve([...store.keys()]),
    delete: (name: string) => (log.deleted.push(name), store.delete(name), Promise.resolve(true)),
  };
  const self = {
    location: { origin: "https://x.test" },
    addEventListener: (type: string, fn: Handler) => (handlers[type] = fn),
    skipWaiting: () => ((log.skip += 1), Promise.resolve()),
    registration: { unregister: () => ((log.unregistered += 1), Promise.resolve(true)) },
    clients: {
      // Like the browser: only controlled windows unless includeUncontrolled is set.
      matchAll: (options?: { includeUncontrolled?: boolean }) =>
        Promise.resolve(
          Array.from(
            { length: options?.includeUncontrolled ? (opts.windows ?? 1) : (opts.controlled ?? 0) },
            () => ({
              url: "u",
              navigate: (u: string) => log.posted.push(["nav", u]),
            }),
          ),
        ),
    },
  };
  const requested: string[] = [];
  const fetcher = (request: { url: string }) => {
    requested.push(request.url);
    return Promise.resolve(opts.responses?.[request.url] ?? new Response("a"));
  };
  class FakeRequest {
    readonly url: string;
    constructor(url: string) {
      this.url = url;
    }
  }
  new Function("self", "caches", "fetch", "Request", js)(self, caches, fetcher, FakeRequest);
  const fire = async (type: string, event: Record<string, unknown> = {}) => {
    const waits: Promise<unknown>[] = [];
    handlers[type]?.({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  return { fire, handlers, store, log, requested, self };
}

const hashOf = async (text: string): Promise<string> =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString(
    "hex",
  );

test("install fetches canonical urls, and rejects redirects, bad status and changed bytes", async () => {
  const good = await hashOf("a");
  const js = renderWorker(
    { "/index.html": good, "/viewer.html": good, "/assets/m.js": good },
    "v1",
  );
  const ok = load(js);
  await ok.fire("install");
  expect(ok.requested.toSorted()).toEqual(["/", "/assets/m.js", "/viewer"]);
  expect([...(ok.store.get("meowquiz-v1")?.keys() ?? [])].toSorted()).toEqual([
    "/assets/m.js",
    "/index.html",
    "/viewer.html",
  ]);

  const missing = load(js, { responses: { "/viewer": new Response("no", { status: 404 }) } });
  await expect(missing.fire("install")).rejects.toThrow("404");

  const redirected = new Response("a");
  Object.defineProperty(redirected, "redirected", { value: true });
  await expect(load(js, { responses: { "/": redirected } }).fire("install")).rejects.toThrow();

  const mixed = load(js, { responses: { "/assets/m.js": new Response("other version") } });
  await expect(mixed.fire("install")).rejects.toThrow("changed during install");
});

test("activate deletes only older meowquiz caches", async () => {
  const w = load(renderWorker({ "/index.html": "h" }, "new"));
  await Promise.allSettled([w.fire("install")]);
  w.store.set("meowquiz-old", new Map());
  w.store.set("other", new Map());
  await w.fire("activate");
  expect(w.log.deleted).toEqual(["meowquiz-old"]);
});

test("a new version never skips waiting by itself, only on the menu message when alone", async () => {
  const js = renderWorker({ "/index.html": "h" }, "v");
  expect(js.match(/skipWaiting\(/g)).toHaveLength(1);
  const w = load(js);
  await Promise.allSettled([w.fire("install")]);
  await w.fire("activate");
  expect(w.log.skip).toBe(0);
  await w.fire("message", { data: { type: "other" } });
  expect(w.log.skip).toBe(0);
  await w.fire("message", { data: { type: "SKIP_WAITING" } });
  expect(w.log.skip).toBe(1);

  const busy = load(js, { windows: 2 });
  const source = { postMessage: (m: unknown) => busy.log.posted.push(m) };
  await busy.fire("message", { data: { type: "SKIP_WAITING" }, source });
  expect(busy.log.skip).toBe(0);
  expect(busy.log.posted).toEqual([{ type: "UPDATE_BUSY" }]);
});

test("navigations map to the precached html; unknown paths and other methods pass through", () => {
  const w = load(
    renderWorker(
      { "/index.html": "h", "/viewer.html": "h", "/remote.html": "h", "/assets/a.js": "h" },
      "v",
    ),
  );
  const responds = (url: string, mode = "navigate", method = "GET"): boolean => {
    let handled = false;
    w.handlers["fetch"]?.({
      request: { url, mode, method },
      respondWith: () => (handled = true),
    });
    return handled;
  };
  for (const path of [
    "/",
    "/index",
    "/index.html",
    "/viewer",
    "/viewer/",
    "/viewer.html?x=1#h",
    "/remote",
    "/remote/",
    "/library",
    "/discover?p=p_0123456789abcdef0123456789abcdef",
    "/editor/abc12",
    "/setup",
    "/play",
  ])
    expect(responds("https://x.test" + path)).toBe(true);
  // Route look-alikes, auth callbacks and missing assets are never answered with the shell.
  for (const path of [
    "/editor",
    "/editor/a/b",
    "/playlist",
    "/api/auth/callback",
    "/assets/missing.js",
  ])
    expect(responds("https://x.test" + path)).toBe(false);
  expect(responds("https://x.test/assets/a.js", "no-cors")).toBe(true);
  expect(responds("https://x.test/nope")).toBe(false);
  // Connected mode: the room API (HTTP and WebSocket upgrade) is never cached or answered by the worker.
  for (const path of ["/api/rooms/mine", "/api/rooms/r1/ws", "/api/pairings/ABCDEF"])
    expect(responds("https://x.test" + path, "cors")).toBe(false);
  // The OAuth return is a navigation to "/": the cached shell serves it, the query is the app's.
  expect(responds("https://x.test/?code=c&state=s&iss=https%3A%2F%2Fauth.test")).toBe(true);
  expect(responds("https://x.test/assets/a.js", "no-cors", "POST")).toBe(false);
  expect(responds("https://evil.test/assets/a.js", "no-cors")).toBe(false);
});

test("kill worker skips waiting, wipes meowquiz caches, unregisters and reloads windows", async () => {
  const w = load(renderKillWorker(), { windows: 2, controlled: 2 });
  await w.fire("install");
  expect(w.log.skip).toBe(1);
  w.store.set("meowquiz-a", new Map());
  w.store.set("other", new Map());
  await w.fire("activate");
  expect(w.log.deleted).toEqual(["meowquiz-a"]);
  expect(w.log.unregistered).toBe(1);
  expect(w.log.posted).toEqual([
    ["nav", "u"],
    ["nav", "u"],
  ]);
});

test("the service worker never answers /api/** (C15): only precached paths are intercepted", () => {
  const js = renderWorker({ "/index.html": "h", "/assets/a.js": "h" }, "v");
  expect(js).toContain("if (!KNOWN.has(path)) return;");
  expect(js).not.toContain("/api/");
  expect(js).toContain('if (request.method !== "GET") return;');
});

test("private room images never enter the shared worker cache: the fetch handler ignores /api/*", async () => {
  // Run the generated worker's own fetch handler against a room media request and a precached file.
  const source = renderWorker({ "/index.html": "h" }, "v");
  const handlers: Record<string, (event: unknown) => void> = {};
  const puts: string[] = [];
  const self = {
    location: { origin: "https://quiz.test" },
    addEventListener: (type: string, fn: (event: unknown) => void) => (handlers[type] = fn),
  };
  const caches = {
    open: async () => ({ put: (k: string) => puts.push(k), match: async () => undefined }),
  };
  const responses: Promise<Response>[] = [];
  const network: string[] = [];
  new Function("self", "caches", "fetch", source)(self, caches, (request: Request) => {
    network.push(request.url);
    return Promise.resolve(new Response("shell"));
  });
  const ask = (path: string): boolean => {
    const before = responses.length;
    handlers["fetch"]?.({
      request: { method: "GET", url: `https://quiz.test${path}`, mode: "no-cors" },
      respondWith: (response: Promise<Response>) => responses.push(response),
    });
    return responses.length > before;
  };
  const name = `${"a".repeat(24)}.webp`;
  expect(ask(`/api/rooms/r1/media/${name}`)).toBe(false); // stays an ordinary network request
  expect(ask("/index.html")).toBe(true); // control: the worker does serve precached files
  await Promise.all(responses);
  expect(network).toEqual(["https://quiz.test/index.html"]);
  expect(puts).toEqual([]); // and never writes a runtime entry
});
