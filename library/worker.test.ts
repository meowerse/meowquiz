import { rawErasure } from "./erasure";
import { describe, expect, test } from "bun:test";
import { MemoryBlob } from "./blob";
import { randomB64, sha256Text } from "./bff/crypto";
import { SessionStore } from "./bff/session-store";
import type { Env } from "./env";
import {
  buildLibrary,
  checkSessions,
  createApp,
  readRoomMedia,
  resolvePrincipal,
  runCron,
} from "./worker";
import { SUB, body, doc, uidOf } from "./test-harness";
import { newTestDb } from "./test-d1";

const APP = "https://app.test";
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

const hexOf = async (b: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");

const srefOf = (c: string): Promise<string> => sha256Text(c.split("=")[1] ?? "");

async function setup() {
  const { db, d1 } = newTestDb();
  const blob = new MemoryBlob();
  const env: Env = {
    DB: d1,
    BLOB: {
      put: async (k, v, o) => blob.put(k, v as Uint8Array, o?.sha256 ?? ""),
      get: async (k) => {
        const b = await blob.get(k);
        return b ? { arrayBuffer: async () => b.buffer as ArrayBuffer } : null;
      },
      list: async ({ prefix, limit }) => ({
        objects: (await blob.list(prefix, limit)).map((key) => ({ key })),
      }),
      delete: (keys) => blob.delete(keys),
    },
    ENVIRONMENT: "test",
    APP_ORIGIN: APP,
    AUTH_ISSUER: "https://auth.test",
    OIDC_CLIENT_ID: "mw_test",
    OIDC_CLIENT_SECRET: "x",
    BFF_TOKEN_KEY: `k1:${randomB64(32)}`,
    PREVIEW_MODE: "open",
  };
  const app = createApp(() => ({ waitUntil: () => undefined }));
  const store = new SessionStore(d1, rawErasure);
  const login = async (sub: string): Promise<string> => {
    const id = randomB64(32);
    const now = Date.now();
    await store.create({
      id_hash: await sha256Text(id),
      sub,
      created_at: now,
      last_seen: now,
      idle_exp: now + 1e9,
      abs_exp: now + 1e9,
      auth_time: 1,
      refresh_enc: "x",
      refresh_gen: 0,
      refresh_lease_until: null,
      at_exp: now + 600_000,
      revoked_at: null,
    });
    return `__Host-mq_sid=${id}`;
  };
  const call = (path: string, cookie: string | null, init: RequestInit = {}) => {
    const mutating = (init.method ?? "GET") !== "GET";
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    if (mutating && !headers.has("origin")) headers.set("origin", APP);
    if (mutating && !headers.has("x-mq-csrf")) headers.set("x-mq-csrf", "1");
    return app.request(`${APP}/api/library/v1${path}`, { ...init, headers }, env);
  };
  return { db, env, app, call, login };
}

const quiz = (n: number) => ({
  schema: 2,
  title: "T",
  version: "1",
  themes: [
    {
      name: "A",
      questions: [
        {
          type: "choice",
          text: "q",
          options: ["a", "b", "c", "d", "e", "f"].slice(0, n),
          correct: 0,
        },
      ],
    },
  ],
});

describe("worker HTTP (C10, C11, C17 W)", () => {
  test("no cookie is 401, every response is private no-store, unknown paths 404", async () => {
    const s = await setup();
    const r = await s.call("/usage", null);
    expect(r.status).toBe(401);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect((await s.app.request(`${APP}/nope`, {}, s.env)).status).toBe(404);
  });

  test("an unconfigured Worker fails closed", async () => {
    const s = await setup();
    const r = await s.app.request(
      `${APP}/api/library/v1/usage`,
      {},
      { ...s.env, OIDC_CLIENT_SECRET: "" },
    );
    expect(r.status).toBe(500);
  });

  test("CSRF: a non-GET needs the exact Origin and x-mq-csrf", async () => {
    const s = await setup();
    const cookie = await s.login(SUB);
    const del = (headers: Record<string, string>) =>
      s.app.request(
        `${APP}/api/library/v1/quizzes/${uidOf(1)}?baseRev=1&gen=g`,
        { method: "DELETE", headers: { cookie, ...headers } },
        s.env,
      );
    expect((await del({})).status).toBe(403);
    expect((await del({ origin: "https://evil.test", "x-mq-csrf": "1" })).status).toBe(403);
    expect((await del({ origin: "https://x.alxnko.dev", "x-mq-csrf": "1" })).status).toBe(403);
    expect((await del({ origin: APP })).status).toBe(403);
    expect((await del({ origin: APP, "x-mq-csrf": "1" })).status).toBe(404); // passed CSRF: no such quiz
  });

  test("create, read, isolate: bob cannot see alice's quiz or media", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const gen = ((await (await s.call("/changes", alice)).json()) as { gen: string }).gen;
    const d = doc("Mine", "q");
    const put = await s.call(`/quizzes/${uidOf(1)}?gen=${gen}`, alice, {
      method: "PUT",
      body: await body(d, 0),
    });
    expect(put.status).toBe(200);
    expect(put.headers.get("cache-control")).toBe("private, no-store");
    expect((await s.call(`/quizzes/${uidOf(1)}`, alice)).status).toBe(200);
    expect((await s.call(`/quizzes/${uidOf(1)}`, bob)).status).toBe(404);
    expect((await s.call(`/quizzes/${uidOf(1)}/revisions`, bob)).status).toBe(404);
    const sha = await hexOf(PNG);
    const name = `${sha.slice(0, 24)}.png`;
    expect(
      (
        await s.call(`/media/${name}`, alice, {
          method: "PUT",
          body: PNG,
          headers: { "x-content-sha256": sha, "content-length": String(PNG.length) },
        })
      ).status,
    ).toBe(201);
    expect((await s.call(`/media/${name}`, bob)).status).toBe(404);
    const got = await s.call(`/media/${name}`, alice);
    expect(got.status).toBe(200);
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    expect(got.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(got.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(got.headers.get("content-type")).toBe("image/png");
  });

  test("x-mq-capabilities lets a new client drop a 6-option question; no header or garbage is refused", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const gen = ((await (await s.call("/changes", alice)).json()) as { gen: string }).gen;
    const send = async (rev: number, n: number, cap?: string) =>
      s.call(`/quizzes/${uidOf(2)}?gen=${gen}`, alice, {
        method: "PUT",
        body: await body(quiz(n), rev),
        ...(cap === undefined ? {} : { headers: { "x-mq-capabilities": cap } }),
      });
    expect((await send(0, 6)).status).toBe(200);
    expect((await send(1, 4)).status).toBe(422);
    expect((await send(1, 4, "garbage," + "x".repeat(500))).status).toBe(422);
    expect((await send(1, 4, "options-variable")).status).toBe(200);
  });

  test("an erased account is 410 ACCOUNT_GONE on every route", async () => {
    const s = await setup();
    const cookie = await s.login(SUB);
    s.db.exec(`INSERT INTO erased_subjects VALUES ('${SUB}', 1)`);
    const r = await s.call("/usage", cookie);
    expect(r.status).toBe(410);
    expect(await r.json()).toEqual({ code: "ACCOUNT_GONE" });
  });

  test("READ_ONLY mutations answer 503", async () => {
    const s = await setup();
    const cookie = await s.login(SUB);
    const r = await s.app.request(
      `${APP}/api/library/v1/media/missing`,
      {
        method: "POST",
        headers: { cookie, origin: APP, "x-mq-csrf": "1" },
        body: JSON.stringify({ names: [] }),
      },
      { ...s.env, LIBRARY_READONLY: "1" },
    );
    expect(r.status).toBe(503);
    expect(((await r.json()) as { code: string }).code).toBe("READ_ONLY");
  });

  test("READ_ONLY /changes answers 503, never an empty list", async () => {
    const s = await setup();
    const cookie = await s.login(SUB);
    const r = await s.app.request(
      `${APP}/api/library/v1/changes?since=0&gen=x`,
      { headers: { cookie } },
      { ...s.env, LIBRARY_READONLY: "1" },
    );
    expect(r.status).toBe(503);
    expect(((await r.json()) as { code: string }).code).toBe("READ_ONLY");
  });

  test("SESSION.resolve returns identity plus sref only and refuses a foreign Origin", async () => {
    const s = await setup();
    const cookie = await s.login(SUB);
    const ctx = { waitUntil: () => undefined };
    const ok = await resolvePrincipal(s.env, ctx, cookie, APP);
    expect(ok).toMatchObject({ ok: true, sub: SUB });
    const none = { ok: false, reason: "none" } as const;
    expect(Object.keys(await resolvePrincipal(s.env, ctx, cookie, null)).toSorted()).toEqual([
      "authTime",
      "createdAt",
      "ok",
      "sref",
      "sub",
    ]);
    expect(await resolvePrincipal(s.env, ctx, cookie, "https://evil.test")).toEqual(none);
    expect(await resolvePrincipal(s.env, ctx, "", null)).toEqual(none);
  });

  test("SESSION.check maps live, ended, gone and preview; empty input touches nothing", async () => {
    const s = await setup();
    const ctx = { waitUntil: () => undefined };
    const cookie = await s.login(SUB);
    const other = await s.login("acct_bob");
    const [a, b] = [await srefOf(cookie), await srefOf(other)];
    expect(await checkSessions(s.env, ctx, [])).toEqual({});
    expect(await checkSessions(s.env, ctx, [a, b, "x".repeat(64)])).toEqual({
      [a]: { state: "live", sub: SUB },
      [b]: { state: "live", sub: "acct_bob" },
      ["x".repeat(64)]: { state: "ended" },
    });
    s.db.exec(`UPDATE sessions SET revoked_at = 1 WHERE id_hash = '${b}'`);
    expect((await checkSessions(s.env, ctx, [b]))[b]).toEqual({ state: "ended" });
    s.db.exec(`INSERT INTO erased_subjects VALUES ('${SUB}', 1)`);
    expect((await checkSessions(s.env, ctx, [a]))[a]).toEqual({ state: "gone" });
    await expect(
      checkSessions(
        s.env,
        ctx,
        Array.from({ length: 9 }, (_, i) => String(i)),
      ),
    ).rejects.toThrow();
  });
});

describe("preview gate", () => {
  test("empty, missing or unknown config is closed; allowlist admits only listed subs; shrinking ends existing sessions", async () => {
    const s = await setup();
    const ctx = { waitUntil: () => undefined };
    const cookie = await s.login(SUB);
    const probe = async (env: Env) =>
      (await s.app.request(`${APP}/api/library/v1/usage`, { headers: { cookie } }, env)).status;
    expect(await probe(s.env)).toBe(200);
    for (const mode of [undefined, "", "bogus", "closed", "OPEN"]) {
      const { PREVIEW_MODE: _open, ...rest } = s.env;
      const env: Env = {
        ...rest,
        PREVIEW_ALLOWLIST: SUB,
        ...(mode === undefined ? {} : { PREVIEW_MODE: mode }),
      };
      expect(await probe(env)).toBe(403);
      const json = await (
        await s.app.request(`${APP}/api/library/v1/usage`, { headers: { cookie } }, env)
      ).json();
      expect(json).toMatchObject({ code: "PREVIEW_ONLY" });
    }
    expect(await probe({ ...s.env, PREVIEW_MODE: "allowlist", PREVIEW_ALLOWLIST: "" })).toBe(403);
    expect(
      await probe({ ...s.env, PREVIEW_MODE: "allowlist", PREVIEW_ALLOWLIST: `x, ${SUB}` }),
    ).toBe(200);
    // the list shrinks: the same session is now refused, and rooms see `preview`
    const shrunk = { ...s.env, PREVIEW_MODE: "allowlist", PREVIEW_ALLOWLIST: "somebody_else" };
    expect(await probe(shrunk)).toBe(403);
    expect(await resolvePrincipal(shrunk, ctx, cookie, APP)).toEqual({
      ok: false,
      reason: "preview",
    } as const);
  });
});

describe("media (C09)", () => {
  test("validation, dedupe counters, MEDIA_MISSING then commit, GC", async () => {
    const { lib, store, clock, blob, db } = (await import("./test-harness")).makeLibrary();
    const gen = await (await import("./test-harness")).gen(lib);
    const sha = await hexOf(PNG);
    const name = `${sha.slice(0, 24)}.png`;
    const withImage = doc("Img", `see [[img:${name}|m]]`);
    const miss = await lib.put(SUB, uidOf(1), gen, await body(withImage, 0));
    expect(!miss.ok && miss.code === "MEDIA_MISSING" && miss.missing).toEqual([name]);
    // validation
    expect((await lib.putMedia(SUB, name.replace(".png", ".webp"), PNG, sha)).ok).toBe(false); // ext vs magic
    expect((await lib.putMedia(SUB, name, PNG, "b".repeat(64))).ok).toBe(false); // sha vs name
    expect((await lib.putMedia(SUB, name, new Uint8Array(5 * 1024 * 1024), sha)).ok).toBe(false);
    expect((await lib.putMedia(SUB, name, Uint8Array.from([1, 2, 3, 4]), sha)).ok).toBe(false);
    expect(blob.objects.size).toBe(0);
    // upload twice: counters move once
    expect((await lib.putMedia(SUB, name, PNG, sha)).ok).toBe(true);
    const once = await store.account(SUB);
    expect((await lib.putMedia(SUB, name, PNG, sha)).ok).toBe(true);
    expect(await store.account(SUB)).toEqual(once ?? null);
    expect(once?.media_count).toBe(1);
    // privacy: no object key carries the account id
    expect(
      [...blob.objects.keys()].every((k) => !k.includes(SUB) && /^lib\/[0-9a-f]{32}\/m\//.test(k)),
    ).toBe(true);
    expect(await lib.mediaMissing(SUB, [name])).toEqual({ ok: true, value: { missing: [] } });
    const put = await lib.put(SUB, uidOf(1), gen, await body(withImage, 0));
    expect(put.ok).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM media_refs").get()).toEqual({ n: 1 });
    // referenced media survive GC; after the quiz is deleted they are marked, then removed
    clock.now += 50 * 3_600_000;
    expect(await lib.gc()).toBe(0);
    await lib.remove(SUB, uidOf(1), 1, gen);
    expect(await lib.gc()).toBe(0); // marks
    expect((await lib.put(SUB, uidOf(2), gen, await body(withImage, 0))).ok).toBe(false); // marked media cannot be committed
    clock.now += 25 * 3_600_000;
    expect(await lib.gc()).toBe(1);
    expect(blob.objects.size).toBe(0);
    expect((await store.account(SUB))?.media_count).toBe(0);
    // a re-upload after collection works again
    expect((await lib.putMedia(SUB, name, PNG, sha)).ok).toBe(true);
    expect((await lib.put(SUB, uidOf(2), gen, await body(withImage, 0))).ok).toBe(true);
  });
});

describe("text-only Worker", () => {
  test("production supports sessions, private text revisions and empty room pins without R2", async () => {
    const s = await setup();
    delete s.env.BLOB;
    Object.assign(s.env, {
      TEXT_ONLY: "1",
      ENVIRONMENT: "production",
      LIFECYCLE_ORIGIN: "https://lc.test",
      ERASURE_PEPPER: `v1:${randomB64(32)}`,
    });
    const cookie = await s.login(SUB);
    const ctx = { waitUntil: () => undefined };
    expect((await resolvePrincipal(s.env, ctx, cookie, APP)).ok).toBe(true);
    const { gen } = (await (await s.call("/changes", cookie)).json()) as { gen: string };
    const path = `/quizzes/${uidOf(1)}`;
    const put = async (text: string, rev: number) =>
      s.call(`${path}?gen=${gen}`, cookie, {
        method: "PUT",
        body: await body(doc("Quiz", text), rev),
      });
    expect((await put("hello", 0)).status).toBe(200);
    expect((await put("again", 1)).status).toBe(200);
    const restore = () =>
      s.call(`${path}/restore?gen=${gen}`, cookie, {
        method: "POST",
        body: JSON.stringify({ rev: 1, baseRev: 2 }),
      });
    expect((await restore()).status).toBe(200);
    expect((await s.call(path, cookie)).status).toBe(200);
    const name = `${"a".repeat(24)}.png`;
    for (const r of [
      await put(`[[img:${name}]]`, 3),
      await s.call("/media/missing", cookie, { method: "POST" }),
      await s.call(`/media/${name}`, cookie, { method: "PUT" }),
      await s.call(`/media/${name}`, cookie),
    ]) {
      expect(r.status).toBe(422);
      expect(await r.json()).toEqual({ code: "QUIZ_INVALID", detail: "text_only" });
    }
    expect((await s.call("/media/missing", null, { method: "POST" })).status).toBe(401);
    s.db.prepare("UPDATE revisions SET refs = ? WHERE rev = 1").run(JSON.stringify([name]));
    expect((await restore()).status).toBe(422);
    expect((await s.call(`${path}?rev=1`, cookie)).status).toBe(422);
    const lib = buildLibrary(s.env);
    expect(await lib.pinMedia(SUB, "room", [], 1)).toEqual({ ok: true });
    expect(await lib.pinMedia(SUB, "room", [name], 1)).toEqual({
      ok: false,
      code: "MEDIA_MISSING",
      missing: [name],
    });
    expect(await readRoomMedia(s.env, SUB, name)).toBeNull();
    await lib.unpinMedia("room");
    Object.assign(s.env, { PUBLIC_LIBRARY: "1", PUBLIC_MEDIA: "1", PUB_KEY_SECRET: "test" });
    expect((await s.app.request(`${APP}/api/library/public/v1/discover`, {}, s.env)).status).toBe(
      200,
    );
    s.env.PUBLIC_LIBRARY = "0";
    await runCron(s.env, ctx);
    expect(s.db.query("SELECT * FROM state").all()).toEqual([]);
  });
});
