import { describe, expect, test } from "bun:test";
import { randomB64, sha256Text } from "../bff/crypto";
import { SessionStore } from "../bff/session-store";
import { MemoryBlob } from "../blob";
import { hmacErasure, rawErasure } from "../erasure";
import type { Env } from "../env";
import { body, doc, uidOf } from "../test-harness";
import { newTestDb } from "../test-d1";
import { createApp } from "../worker";
import { gracedRefused, modeOf, publicEraser, resetIsolateState, runPublicCron } from "./routes";

const APP = "https://app.test";
const PUB = "/api/library/public/v1";

const postJson = (b: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(b) });

async function setup(over: Partial<Env> = {}) {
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
    PUBLIC_LIBRARY: "1",
    PUB_KEY_SECRET: "route-test-secret",
    ...over,
  };
  resetIsolateState();
  const app = createApp(() => ({ waitUntil: () => undefined }));
  const store = new SessionStore(
    d1,
    (over.ERASURE_PEPPER && hmacErasure(over.ERASURE_PEPPER)) || rawErasure,
  );
  const login = async (sub: string, authTime = 1, atExpOffset = 600_000): Promise<string> => {
    const id = randomB64(32);
    const now = Date.now();
    await store.create({
      id_hash: await sha256Text(id),
      sub,
      created_at: now,
      last_seen: now,
      idle_exp: now + 1e9,
      abs_exp: now + 1e9,
      auth_time: authTime,
      refresh_enc: "x",
      refresh_gen: 0,
      refresh_lease_until: null,
      at_exp: now + atExpOffset,
      revoked_at: null,
    });
    return `__Host-mq_sid=${id}`;
  };
  const call = (
    path: string,
    cookie: string | null,
    init: RequestInit & { csrf?: boolean; origin?: string | null } = {},
  ) => {
    const { csrf = true, origin, ...rest } = init;
    const mutating = (rest.method ?? "GET") !== "GET";
    const headers = new Headers(rest.headers);
    if (cookie) headers.set("cookie", cookie);
    if (origin) headers.set("origin", origin);
    else if (mutating && csrf && origin === undefined) headers.set("origin", APP);
    if (mutating && csrf) headers.set("x-mq-csrf", "1");
    return app.request(`${APP}${path}`, { ...rest, headers }, env);
  };
  /** Alice saves a private quiz through the library API and publishes it through the public API. */
  const publish = async (cookie: string, n: number, title: string, vis = "public") => {
    const d = doc(title, `question ${n}`);
    const uid = uidOf(n);
    const gen = (await (await call("/api/library/v1/changes?since=0&gen=", cookie)).json()) as {
      gen: string;
    };
    const put = await call(`/api/library/v1/quizzes/${uid}?gen=${gen.gen}`, cookie, {
      method: "PUT",
      body: await body(d, 0),
    });
    const head = (await put.json()) as { head: { rev: number; hash: string } };
    const res = await call(
      `${PUB}/mine`,
      cookie,
      postJson({
        uid,
        rev: head.head.rev,
        hash: head.head.hash,
        category: "general",
        language: "en",
        visibility: vis,
        ack: true,
      }),
    );
    return { res, item: ((await res.clone().json()) as { item: { pid: string } }).item };
  };
  return { db, d1, env, blob, app, call, login, json: postJson, publish };
}

const ANON_ROUTES = (pid: string) => [
  `${PUB}/discover`,
  `${PUB}/search?q=planet`,
  `${PUB}/p/${pid}`,
];

describe("flags (PB17)", () => {
  test("modeOf: TEXT_ONLY=1 keeps PUBLIC_LIBRARY, missing PUB_KEY_SECRET fails closed", () => {
    expect(modeOf({ TEXT_ONLY: "1", PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" } as Env)).toBe(
      "open",
    );
    expect(
      modeOf({ TEXT_ONLY: "1", PUBLIC_LIBRARY: "allowlist", PUB_KEY_SECRET: "k" } as Env),
    ).toBe("allowlist");
    expect(modeOf({ TEXT_ONLY: "1", PUBLIC_LIBRARY: "0", PUB_KEY_SECRET: "k" } as Env)).toBe("off");
    expect(modeOf({ TEXT_ONLY: "1", PUBLIC_LIBRARY: "1" } as Env)).toBe("off");
    expect(modeOf({ TEXT_ONLY: "1", PUBLIC_LIBRARY: "allowlist" } as Env)).toBe("off");
    expect(modeOf({ TEXT_ONLY: "1" } as Env)).toBe("off");
  });

  test("PUBLIC_LIBRARY=0 (and a missing key secret) is 404 on every public route", async () => {
    for (const over of [
      { PUBLIC_LIBRARY: "0" },
      {},
      { PUBLIC_LIBRARY: undefined },
      { PUB_KEY_SECRET: undefined },
    ] as Partial<Env>[]) {
      const s = await setup({ PUBLIC_LIBRARY: "0", ...over });
      if (!("PUBLIC_LIBRARY" in over) && !("PUB_KEY_SECRET" in over)) s.env.PUBLIC_LIBRARY = "0";
      if ("PUB_KEY_SECRET" in over) {
        delete s.env.PUB_KEY_SECRET;
        s.env.PUBLIC_LIBRARY = "1";
      }
      const cookie = await s.login("acct_alice");
      const pid = `p_${"a".repeat(32)}`;
      for (const [method, path] of [
        ["GET", `${PUB}/discover`],
        ["GET", `${PUB}/search?q=ab`],
        ["GET", `${PUB}/p/${pid}`],
        ["POST", `${PUB}/p/${pid}/open`],
        ["GET", `${PUB}/me`],
        ["GET", `${PUB}/mine`],
        ["POST", `${PUB}/mine`],
        ["GET", `${PUB}/mod/queue`],
        ["POST", `${PUB}/p/${pid}/reports`],
      ] as const) {
        const r = await s.call(path, cookie, { method });
        expect(r.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  test("allowlist: anonymous 404, allowlisted 200, other session 404, responses no-store", async () => {
    const s = await setup({ PUBLIC_LIBRARY: "allowlist", PUBLIC_ALLOWLIST: "acct_alice, acct_x" });
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const anon = await s.call(`${PUB}/discover`, null);
    const other = await s.call(`${PUB}/discover`, bob);
    const unknown = await s.call(`/api/library/nope`, null);
    expect(anon.status).toBe(404);
    expect(other.status).toBe(404);
    expect(await anon.text()).toBe("Not found"); // m5: same body as an unknown path
    expect(await other.text()).toBe(await unknown.text());
    const ok = await s.call(`${PUB}/discover`, alice);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
  });

  test("image documents are refused while PUBLIC_MEDIA is off", async () => {
    const s = await setup();
    const cookie = await s.login("acct_alice");
    const uid = uidOf(9);
    const d = {
      schema: 2,
      title: "I",
      version: "1",
      themes: [
        {
          name: "A",
          questions: [{ type: "text", text: "[[img:aaaaaaaaaaaaaaaaaaaaaaaa.png]]", answer: "a" }],
        },
      ],
    };
    const { contentHash } = await import("../../src/core/content-hash");
    const hash = await contentHash(d);
    s.db.exec(
      `INSERT INTO revisions (sub, uid, rev, content_hash, doc, refs, bytes, created_at) VALUES ('acct_alice', '${uid}', 1, '${hash}', '${JSON.stringify(d)}', '[]', 9, 1)`,
    );
    const r = await s.call(
      `${PUB}/mine`,
      cookie,
      s.json({
        uid,
        rev: 1,
        hash,
        category: "general",
        language: "en",
        visibility: "public",
        ack: true,
      }),
    );
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: "MEDIA_NOT_ALLOWED" });
  });

  test("text-only (TEXT_ONLY=1, no BLOB): publish, discover, search, copy, report and moderation work", async () => {
    const s = await setup({ TEXT_ONLY: "1", PUBLIC_MEDIA: "1" });
    delete s.env.BLOB;
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const { res, item } = await s.publish(alice, 1, "Planet text");
    expect(res.status).toBe(201);
    expect(item).toMatchObject({ state: "live", hasMedia: false });
    const discover = await s.call(`${PUB}/discover`, null);
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({
      items: [{ pid: item.pid, hasMedia: false }],
    });
    const search = await s.call(`${PUB}/search?q=planet`, null);
    expect(search.status).toBe(200);
    expect(await search.json()).toMatchObject({ items: [{ pid: item.pid }] });
    const copy = await s.call(`${PUB}/p/${item.pid}/open`, null, s.json({ intent: "copy" }));
    expect(copy.status).toBe(200);
    expect(await copy.json()).toMatchObject({ pid: item.pid, doc: { schema: 2 }, media: [] });
    const report = await s.call(
      `${PUB}/p/${item.pid}/reports`,
      bob,
      s.json({ category: "spam", ver: 1, detail: "" }),
    );
    expect(report.status).toBe(201);
    s.db.exec("INSERT INTO pub_roles (sub, role, added_at) VALUES ('acct_bob', 'moderator', 1)");
    const mod = await s.call(
      `${PUB}/mod/p/${item.pid}/action`,
      bob,
      s.json({ action: "quarantine", reason: "spam" }),
    );
    expect(mod.status).toBe(200);
    expect(await mod.json()).toMatchObject({ state: "quarantined" });
    expect(s.blob.objects.size).toBe(0);
  });

  test("text-only no-BLOB: image-bearing publish is still refused and stores nothing", async () => {
    const s = await setup({ TEXT_ONLY: "1", PUBLIC_MEDIA: "1" });
    delete s.env.BLOB;
    const cookie = await s.login("acct_alice");
    const uid = uidOf(10);
    const d = {
      schema: 2,
      title: "I",
      version: "1",
      themes: [
        {
          name: "A",
          questions: [{ type: "text", text: "[[img:aaaaaaaaaaaaaaaaaaaaaaaa.png]]", answer: "a" }],
        },
      ],
    };
    const { contentHash } = await import("../../src/core/content-hash");
    const hash = await contentHash(d);
    s.db.exec(
      `INSERT INTO revisions (sub, uid, rev, content_hash, doc, refs, bytes, created_at) VALUES ('acct_alice', '${uid}', 1, '${hash}', '${JSON.stringify(d)}', '[]', 9, 1)`,
    );
    const r = await s.call(
      `${PUB}/mine`,
      cookie,
      s.json({
        uid,
        rev: 1,
        hash,
        category: "general",
        language: "en",
        visibility: "public",
        ack: true,
      }),
    );
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: "MEDIA_NOT_ALLOWED" });
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_listings").get()).toEqual({ n: 0 });
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_versions").get()).toEqual({ n: 0 });
  });

  test("text-only cron fails closed without PUB_KEY_SECRET and reconciles with it", async () => {
    const s = await setup({ TEXT_ONLY: "1" });
    delete s.env.BLOB;
    delete s.env.PUB_KEY_SECRET;
    s.db.exec(
      `INSERT INTO pub_listings (pid, publisher_sub, src_uid, state, visibility, title, category, language, created_at, published_at, updated_at)
       VALUES ('p_a', 'acct_alice', 'q_a', 'live', 'public', 'T', 'general', 'en', 1, 1, 1)`,
    );
    s.db.exec(
      "INSERT INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at) VALUES ('old', 'purge', 'acct_alice', 'done', 'rooms', 1, 1)",
    );
    await runPublicCron(s.env, rawErasure);
    expect(s.db.query("SELECT publisher_sub FROM pub_listings WHERE pid = 'p_a'").get()).toEqual({
      publisher_sub: "acct_alice",
    });
    expect(s.db.query("SELECT v FROM state WHERE k = 'pub_purge_mark'").get()).toBeNull();
    s.env.PUB_KEY_SECRET = "route-test-secret";
    await runPublicCron(s.env, rawErasure);
    expect(s.db.query("SELECT * FROM pub_listings WHERE pid = 'p_a'").get()).toBeNull();
    expect(s.db.query("SELECT v FROM state WHERE k = 'pub_purge_mark'").get()).toEqual({
      v: "1:acct_alice",
    });
  });
});

describe("anonymous routes (PB12 PB07 PB09)", () => {
  test("identical bodies and headers with no cookie, a session cookie and a foreign Origin; no CORS, no Set-Cookie", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const { res, item } = await s.publish(alice, 1, "Planet quiz");
    expect(res.status).toBe(201);
    for (const path of ANON_ROUTES(item.pid)) {
      const seen: { status: number; text: string; headers: string }[] = [];
      for (const [cookie, origin] of [
        [null, undefined],
        [bob, undefined],
        [alice, undefined],
        [bob, "https://evil.example"],
        [null, "https://evil.example"],
      ] as const) {
        const r = await s.call(path, cookie, { origin: origin ?? null });
        const h = [...r.headers.entries()]
          .filter(([k]) => k !== "date")
          .toSorted()
          .map(([k, v]) => `${k}:${v}`)
          .join("|");
        seen.push({ status: r.status, text: await r.text(), headers: h });
        expect(r.headers.get("set-cookie")).toBeNull();
        expect([...r.headers.keys()].some((k) => k.startsWith("access-control-"))).toBe(false);
        expect(r.headers.get("vary")).toBeNull();
        expect(r.headers.get("cache-control")).toBe("public, max-age=60");
        expect(r.headers.get("x-robots-tag")).toBe("noindex");
      }
      expect(new Set(seen.map((x) => `${x.status}${x.text}${x.headers}`)).size, path).toBe(1);
      const first = await s.call(path, null);
      const etag = first.headers.get("etag") ?? "";
      expect(etag).not.toBe("");
      const cond = await s.call(path, bob, { headers: { "if-none-match": etag } });
      expect(cond.status).toBe(304);
      expect(cond.headers.get("cache-control")).toBe("public, max-age=60");
    }
    // Errors and user routes are never publicly cacheable.
    const missing = await s.call(`${PUB}/p/p_${"0".repeat(32)}`, null);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("private, no-store");
    for (const path of [`${PUB}/me`, `${PUB}/mine`]) {
      const r = await s.call(path, alice);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("private, no-store");
    }
    expect((await s.call(`${PUB}/mine`, null)).status).toBe(401);
    expect((await s.call(`${PUB}/discover?limit=0`, null)).status).toBe(400);
    expect((await s.call(`${PUB}/discover?cursor=x`, null)).status).toBe(400);
    expect((await s.call(`${PUB}/search?q=${"a".repeat(101)}`, null)).status).toBe(400);
  });

  test("an anonymous request never touches the session store (cookie is not even read)", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const { item } = await s.publish(alice, 1, "Planet");
    s.db.exec("UPDATE sessions SET last_seen = 5"); // any resolveSession would touch it to now
    const before = s.db.query("SELECT last_seen, idle_exp FROM sessions").all();
    await s.call(`${PUB}/p/${item.pid}`, alice);
    await s.call(`${PUB}/discover`, alice);
    expect(s.db.query("SELECT last_seen, idle_exp FROM sessions").all()).toEqual(before);
  });

  test("no response leaks publisher identity (PB07)", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const { item } = await s.publish(alice, 1, "Planet");
    const src = uidOf(1);
    const texts: string[] = [];
    for (const path of ANON_ROUTES(item.pid)) texts.push(await (await s.call(path, bob)).text());
    texts.push(
      await (await s.call(`${PUB}/p/${item.pid}/open`, null, s.json({ intent: "play" }))).text(),
    );
    texts.push(await (await s.call(`${PUB}/me`, bob)).text());
    for (const t of texts)
      for (const secret of ["acct_alice", src]) expect(t).not.toContain(secret);
    const kh =
      (s.db.query("SELECT kh FROM pub_usage").get() as { kh: string } | null)?.kh ?? "zzzz";
    for (const t of texts) expect(t).not.toContain(kh);
    const mine = await (await s.call(`${PUB}/mine`, alice)).text();
    expect(mine).toContain(src);
    expect(mine).not.toContain("acct_alice");
  });

  test("anonymous open works, counts once, and needs the CSRF pair (PB09 PB13)", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const { item } = await s.publish(alice, 1, "Planet");
    const r = await s.call(`${PUB}/p/${item.pid}/open`, null, s.json({ intent: "play" }));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(await r.json()).toMatchObject({ pid: item.pid, ver: 1, doc: { schema: 2 } });
    await s.call(`${PUB}/p/${item.pid}/open`, null, s.json({ intent: "play" }));
    expect(s.db.query("SELECT plays FROM pub_listings").get()).toEqual({ plays: 1 });
    expect(
      (
        await s.call(`${PUB}/p/${item.pid}/open`, null, {
          ...s.json({ intent: "play" }),
          csrf: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await s.call(`${PUB}/p/${item.pid}/open`, null, {
          ...s.json({ intent: "play" }),
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    expect(
      (await s.call(`${PUB}/p/${item.pid}/open`, null, s.json({ intent: "nope" }))).status,
    ).toBe(400);
  });

  test("the breaker state sheds every route, and the per-isolate limit answers 429", async () => {
    const s = await setup();
    resetIsolateState();
    s.db.exec("INSERT OR REPLACE INTO state (k, v) VALUES ('pub_breaker', '1')");
    const shed = await s.call(`${PUB}/discover`, null);
    expect(shed.status).toBe(503);
    expect(shed.headers.get("cache-control")).toBe("private, no-store");
    s.db.exec("DELETE FROM state WHERE k = 'pub_breaker'");
    resetIsolateState();
    const codes: number[] = [];
    for (let i = 0; i < 125; i++)
      codes.push(
        (await s.call(`${PUB}/discover`, null, { headers: { "cf-connecting-ip": "9.9.9.9" } }))
          .status,
      );
    expect(codes.filter((c) => c === 429).length).toBe(5);
    expect(
      (await s.call(`${PUB}/discover`, null, { headers: { "cf-connecting-ip": "8.8.8.8" } }))
        .status,
    ).toBe(200);
    resetIsolateState();
  });
});

describe("user and mod routes (PB13 PB14)", () => {
  test("every non-GET refuses a missing Origin or x-mq-csrf", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const pid = `p_${"b".repeat(32)}`;
    for (const [method, path] of [
      ["POST", `${PUB}/mine`],
      ["POST", `${PUB}/mine/${pid}/versions`],
      ["PATCH", `${PUB}/mine/${pid}`],
      ["DELETE", `${PUB}/mine/${pid}`],
      ["POST", `${PUB}/mine/${pid}/appeal`],
      ["POST", `${PUB}/p/${pid}/reports`],
      ["POST", `${PUB}/mod/p/${pid}/action`],
    ] as const) {
      expect(
        (await s.call(path, alice, { method, csrf: false })).status,
        `${method} ${path} no csrf`,
      ).toBe(403);
      expect(
        (await s.call(path, alice, { method, origin: "https://evil.example" })).status,
        `${method} ${path} origin`,
      ).toBe(403);
    }
  });

  test("mod routes: non-mod 403, stale auth on takedown, fresh auth works, own listing 403", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const { item } = await s.publish(alice, 1, "Planet");
    expect((await s.call(`${PUB}/mod/queue`, bob)).status).toBe(403);
    s.db.exec(
      "INSERT INTO pub_roles (sub, role, added_at) VALUES ('acct_bob', 'admin', 1), ('acct_alice', 'moderator', 1)",
    );
    expect((await s.call(`${PUB}/mod/queue`, bob)).status).toBe(200);
    const act = (cookie: string, action: string) =>
      s.call(`${PUB}/mod/p/${item.pid}/action`, cookie, s.json({ action, reason: "spam" }));
    expect(await (await act(bob, "takedown")).json()).toEqual({ code: "FRESH_AUTH_REQUIRED" });
    expect((await act(bob, "quarantine")).status).toBe(200); // not a fresh-auth action
    const freshBob = await s.login("acct_bob", Math.floor(Date.now() / 1000));
    const aliceFresh = await s.login("acct_alice", Math.floor(Date.now() / 1000));
    expect((await act(aliceFresh, "takedown")).status).toBe(403); // own listing
    expect((await act(freshBob, "takedown")).status).toBe(200);
    const view = await (await s.call(`${PUB}/mod/p/${item.pid}`, freshBob)).text();
    expect(view).not.toContain("acct_alice");
    expect((await s.call(`${PUB}/p/${item.pid}`, null)).status).toBe(410);
  });

  test("publish, patch CAS, report, unpublish over HTTP", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const { item } = await s.publish(alice, 1, "Planet");
    const patch = (b: unknown) =>
      s.call(`${PUB}/mine/${item.pid}`, alice, { method: "PATCH", body: JSON.stringify(b) });
    expect((await patch({ metaVer: 1, title: "Planet two" })).status).toBe(200);
    const stale = await patch({ metaVer: 1, title: "x" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CONFLICT", item: { metaVer: 2 } });
    const rep = await s.call(
      `${PUB}/p/${item.pid}/reports`,
      bob,
      s.json({ category: "spam", ver: 1, detail: "" }),
    );
    expect(rep.status).toBe(201);
    expect(
      (
        await s.call(
          `${PUB}/p/${item.pid}/reports`,
          bob,
          s.json({ category: "spam", ver: 1, detail: "" }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await s.call(
          `${PUB}/p/${item.pid}/reports`,
          null,
          s.json({ category: "spam", ver: 1, detail: "" }),
        )
      ).status,
    ).toBe(401);
    expect((await s.call(`${PUB}/mine/${item.pid}`, bob, { method: "DELETE" })).status).toBe(404);
    const del = await s.call(`${PUB}/mine/${item.pid}`, alice, { method: "DELETE" });
    expect(await del.json()).toMatchObject({ item: { state: "unpublished" } });
    expect((await s.call(`${PUB}/p/${item.pid}`, null)).status).toBe(410);
    expect((await s.call(`${PUB}/mine/${item.pid}`, alice, { method: "DELETE" })).status).toBe(200);
  });

  test("an erased account gets 410 and LIBRARY_READONLY refuses publishes but serves reads", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const { item } = await s.publish(alice, 1, "Planet");
    s.env.LIBRARY_READONLY = "1";
    expect((await s.call(`${PUB}/mine`, alice)).status).toBe(200);
    expect((await s.call(`${PUB}/mine/${item.pid}`, alice, { method: "DELETE" })).status).toBe(503);
    expect(
      (await s.call(`${PUB}/p/${item.pid}/open`, null, s.json({ intent: "play" }))).status,
    ).toBe(200);
    s.env.LIBRARY_READONLY = "0";
    s.db.exec("INSERT INTO erased_subjects (sub, erased_at) VALUES ('acct_alice', 1)");
    // Phase A also un-serves the listings (the keyed record cannot be joined to publisher_sub).
    await s.d1.batch((await publicEraser(s.env)?.("acct_alice", Date.now())) ?? []);
    expect((await s.call(`${PUB}/mine`, alice)).status).toBe(410);
    expect((await s.call(`${PUB}/p/${item.pid}`, null)).status).toBe(404);
    expect(await (await s.call(`${PUB}/discover`, null)).json()).toMatchObject({ items: [] });
  });
});

describe("review fixes at the HTTP edge (I1 M1 M7 M10)", () => {
  test("report answers carry the content/privacy contact addresses (I1)", async () => {
    const s = await setup();
    const alice = await s.login("acct_alice");
    const bob = await s.login("acct_bob");
    const { item } = await s.publish(alice, 1, "Planet");
    for (const status of [201, 200]) {
      const r = await s.call(
        `${PUB}/p/${item.pid}/reports`,
        bob,
        s.json({ category: "spam", ver: 1, detail: "" }),
      );
      expect(r.status).toBe(status);
      expect(await r.json()).toMatchObject({
        contact: { content: "contact@alxnko.dev", privacy: "privacy@alxnko.dev" },
      });
    }
  });

  test("a grace-served session cannot moderate or publish (M1)", () => {
    expect(gracedRefused("mod", "GET", `${PUB}/mod/queue`)).toBe(true);
    expect(gracedRefused("user", "POST", `${PUB}/mine`)).toBe(true);
    expect(gracedRefused("user", "POST", `${PUB}/mine/p_${"a".repeat(32)}/versions`)).toBe(true);
    expect(gracedRefused("user", "PATCH", `${PUB}/mine/p_${"a".repeat(32)}`)).toBe(true);
    expect(gracedRefused("user", "DELETE", `${PUB}/mine/p_${"a".repeat(32)}`)).toBe(false);
    expect(gracedRefused("user", "POST", `${PUB}/mine/p_${"a".repeat(32)}/appeal`)).toBe(false);
    expect(gracedRefused("user", "GET", `${PUB}/mine`)).toBe(false);
    expect(gracedRefused("user", "POST", `${PUB}/p/p_${"a".repeat(32)}/reports`)).toBe(false);
  });

  test("anonymous JSON is nosniff with a locked-down CSP (M7)", async () => {
    const s = await setup();
    const r = await s.call(`${PUB}/discover`, null);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'");
  });

  test("a disabled feature answers exactly like an unknown path (M10)", async () => {
    const off = await setup({ PUBLIC_LIBRARY: "0" });
    const a = await off.call(`${PUB}/discover`, null);
    const b = await off.call(`/api/library/nope`, null);
    expect(a.status).toBe(404);
    expect(await a.text()).toBe(await b.text());
    expect(a.headers.get("cache-control")).toBe(b.headers.get("cache-control"));
    expect([...a.headers.keys()].toSorted()).toEqual([...b.headers.keys()].toSorted());
  });
});
