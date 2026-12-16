import { rawErasure } from "./erasure";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { accountPrefix, MemoryBlob } from "./blob";
import { randomB64, sha256Text } from "./bff/crypto";
import { SessionStore } from "./bff/session-store";
import type { Env } from "./env";
import { Budget, SETTLE_MS, runLifecycleJobs, runPurge } from "./lifecycle/jobs";
import type { RoomsLifecycle } from "./lifecycle-rooms";
import { CLIENT_ID, ISSUER, fakeAuth } from "./test-auth";
import { newTestDb } from "./test-d1";
import { body, doc, gen, uidOf } from "./test-harness";
import { buildLibrary, createApp, jobDeps, runCron } from "./worker";

const APP = "https://app.test";
const LC = "https://lc.test";
const A = "acct_alice01";
const B = "acct_bobby01";
const BCL = "http://schemas.openid.net/event/backchannel-logout";
const PURGED = "https://schemas.openid.net/secevent/risc/event-type/account-purged";
const VERIFY = "https://schemas.openid.net/secevent/ssf/event-type/verification";
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
const HOUR = 3_600_000;

const hexOf = async (b: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");

const head = (typ: string, over: Record<string, unknown> = {}) => ({
  alg: "ES256",
  typ,
  kid: "k1",
  ...over,
});

type Removed = { sub: string; kind: "erase" | "revoke"; revokedBefore?: number };

/** The real Hono app (`createApp`) over real D1 SQL, a fake Auth for the JWKS, a recording ROOMS and a fault-injectable R2. */
async function setup(envOver: Partial<Env> = {}) {
  const { db, d1 } = newTestDb();
  const blob = new MemoryBlob();
  const clock = { now: Date.now() };
  const auth = await fakeAuth(clock);
  const faults = {
    authDown: false,
    r2Delete: false,
    onList: null as (() => void) | null,
  };
  const rooms = {
    calls: [] as Removed[],
    mode: "ok" as "ok" | "down" | "failed",
  };
  const roomsBinding: RoomsLifecycle = {
    accountRemoved: async (input) => {
      rooms.calls.push(input);
      if (rooms.mode === "down") throw new Error("rooms down");
      return rooms.mode === "failed"
        ? { rooms: 2, closed: 1, failed: 1 }
        : { rooms: 1, closed: 1, failed: 0 };
    },
  };
  const env: Env = {
    DB: d1,
    BLOB: {
      put: async (k, v, o) => blob.put(k, v as Uint8Array, o?.sha256 ?? ""),
      get: async (k) => {
        const b = await blob.get(k);
        return b ? { arrayBuffer: async () => b.buffer as ArrayBuffer } : null;
      },
      list: async ({ prefix, limit }) => (
        faults.onList?.(),
        {
          objects: (await blob.list(prefix, limit)).map((key) => ({ key })),
        }
      ),
      delete: async (keys) => {
        if (faults.r2Delete) throw new Error("r2 down");
        await blob.delete(keys);
      },
    },
    ENVIRONMENT: "test",
    APP_ORIGIN: APP,
    LIFECYCLE_ORIGIN: LC,
    AUTH_ISSUER: ISSUER,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: "x",
    BFF_TOKEN_KEY: `k1:${randomB64(32)}`,
    PREVIEW_MODE: "open",
    LIBRARY_LIFECYCLE_RECEIVER: "1",
    ROOMS: roomsBinding,
    ...envOver,
  };
  const pending: Promise<unknown>[] = [];
  const app = createApp(() => ({ waitUntil: (p) => void pending.push(p) }), {
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      faults.authDown
        ? Promise.reject(new Error("auth down"))
        : auth.fetch(input, init)) as typeof fetch,
    now: () => clock.now,
  });
  let n = 0;
  const sec = (): number => Math.floor(clock.now / 1000);
  const claims = (over: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: CLIENT_ID,
    iat: sec(),
    exp: sec() + 120,
    jti: `evt_${(n += 1).toString(16).padStart(32, "0")}`,
    toe: sec(),
    ...over,
  });
  const t = {
    logout: (sub: string, over: Record<string, unknown> = {}, h: Record<string, unknown> = {}) =>
      auth.signWith(head("logout+jwt", h), { ...claims(), sub, events: { [BCL]: {} }, ...over }),
    purge: (sub: string, over: Record<string, unknown> = {}, h: Record<string, unknown> = {}) =>
      auth.signWith(head("secevent+jwt", h), {
        ...claims(),
        sub_id: { format: "iss_sub", iss: ISSUER, sub },
        events: { [PURGED]: {} },
        ...over,
      }),
    verify: (over: Record<string, unknown> = {}) =>
      auth.signWith(head("secevent+jwt"), {
        ...claims(),
        sub_id: { format: "opaque", id: CLIENT_ID },
        events: { [VERIFY]: { state: "s".repeat(30) } },
        ...over,
      }),
  };
  const postLogout = (token: string, init: RequestInit = {}, e: Env = env) =>
    app.request(
      `${LC}/oidc/backchannel-logout`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${token}`,
        ...init,
      },
      e,
    );
  const postEvent = (token: string, init: RequestInit = {}, e: Env = env) =>
    app.request(
      `${LC}/oidc/security-events`,
      {
        method: "POST",
        headers: { "content-type": "application/secevent+jwt" },
        body: token,
        ...init,
      },
      e,
    );
  const sessions = new SessionStore(d1, rawErasure);
  const login = async (sub: string, createdAt: number): Promise<string> => {
    const id = randomB64(32);
    await sessions.create({
      id_hash: await sha256Text(id),
      sub,
      created_at: createdAt,
      last_seen: createdAt,
      idle_exp: Date.now() + 1e9,
      abs_exp: Date.now() + 1e9,
      auth_time: 1,
      refresh_enc: "x",
      refresh_gen: 0,
      refresh_lease_until: null,
      at_exp: Date.now() + 600_000,
      revoked_at: null,
    });
    return `__Host-mq_sid=${id}`;
  };
  /** A quiz (revision), one media object in R2 + D1, and a room pin: everything a purge must remove. */
  const seed = async (sub: string): Promise<string> => {
    const lib = buildLibrary(env);
    const g = await gen(lib, sub);
    expect((await lib.put(sub, uidOf(1), g, await body(doc(), 0))).ok).toBe(true);
    const bytes = new Uint8Array([...PNG, 7]);
    const sha = await hexOf(bytes);
    const name = `${sha.slice(0, 24)}.png`;
    expect((await lib.putMedia(sub, name, bytes, sha)).ok).toBe(true);
    expect(await lib.pinMedia(sub, "room1", [name], 9e15)).toEqual({ ok: true });
    return name;
  };
  const count = (table: string, sub: string): number =>
    (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE sub = ?`).get(sub) as { n: number }).n;
  const live = (sub: string): number =>
    (
      db
        .query("SELECT COUNT(*) AS n FROM sessions WHERE sub = ? AND revoked_at IS NULL")
        .get(sub) as {
        n: number;
      }
    ).n;
  const objects = async (sub: string): Promise<number> => {
    const prefix = await accountPrefix(sub);
    return [...blob.objects.keys()].filter((k) => k.startsWith(prefix)).length;
  };
  const job = (sub: string) =>
    db.query("SELECT phase, cursor FROM lifecycle_jobs WHERE sub = ?").get(sub) as {
      phase: string;
      cursor: string | null;
    } | null;
  const cron = () => runLifecycleJobs(jobDeps(env, () => clock.now));
  return {
    db,
    blob,
    clock,
    auth,
    faults,
    rooms,
    env,
    app,
    t,
    postLogout,
    postEvent,
    login,
    seed,
    count,
    live,
    objects,
    job,
    cron,
    sec,
    settle: () => Promise.all(pending.splice(0)),
    usage: (cookie: string) =>
      app.request(`${APP}/api/library/v1/usage`, { headers: { cookie } }, env),
  };
}

let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = spyOn(console, "error").mockImplementation(() => undefined);
  spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
});

describe("C39 receiver exposure", () => {
  test("404 while the flag is off, on the app host, on other paths and methods; /api/* is 404 on the lifecycle host", async () => {
    const s = await setup();
    const off = { ...s.env, LIBRARY_LIFECYCLE_RECEIVER: "0" };
    const token = await s.t.logout(A);
    expect((await s.postLogout(token, {}, off)).status).toBe(404);
    expect((await s.postEvent(await s.t.purge(A), {}, off)).status).toBe(404);
    expect(
      (await s.postEvent(await s.t.purge(A), {}, { ...s.env, LIBRARY_LIFECYCLE_RECEIVER: "" }))
        .status,
    ).toBe(404);
    for (const path of ["/oidc/backchannel-logout", "/oidc/security-events"]) {
      expect(
        (await s.app.request(`${APP}${path}`, { method: "POST", body: "x" }, s.env)).status,
      ).toBe(404);
      expect((await s.app.request(`${LC}${path}`, { method: "GET" }, s.env)).status).toBe(404);
    }
    expect((await s.app.request(`${LC}/oidc/other`, { method: "POST" }, s.env)).status).toBe(404);
    expect((await s.app.request(`${LC}/api/library/v1/usage`, {}, s.env)).status).toBe(404);
    expect((await s.app.request(`${LC}/api/auth/session`, {}, s.env)).status).toBe(404);
    expect(s.count("erased_subjects", A)).toBe(0);
  });

  test("an unconfigured Worker (no issuer or client id) answers 503, never accepts", async () => {
    const s = await setup();
    const r = await s.postLogout(await s.t.logout(A), {}, { ...s.env, OIDC_CLIENT_ID: "" });
    expect(r.status).toBe(503);
  });

  test("Origin present is 403; an oversized body is 413 (declared and streamed); responses are no-store", async () => {
    const s = await setup();
    const token = await s.t.logout(A);
    const withOrigin = await s.postLogout(token, {
      headers: { "content-type": "application/x-www-form-urlencoded", origin: APP },
    });
    expect(withOrigin.status).toBe(403);
    const declared = await s.postEvent("x", {
      headers: { "content-type": "application/secevent+jwt", "content-length": "9000" },
    });
    expect(declared.status).toBe(413);
    const streamed = await s.app.request(
      `${LC}/oidc/security-events`,
      {
        method: "POST",
        headers: { "content-type": "application/secevent+jwt" },
        body: new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(5000));
            c.enqueue(new Uint8Array(5000));
            c.close();
          },
        }),
        duplex: "half",
      } as RequestInit,
      s.env,
    );
    expect(streamed.status).toBe(413);
    expect(withOrigin.headers.get("cache-control")).toBe("no-store");
    expect(withOrigin.headers.get("access-control-allow-origin")).toBeNull();
  });
});

/** A fresh Worker per attempt: posts the token and proves nothing happened. */
const rejects = async (
  status: number,
  mint: (s: Awaited<ReturnType<typeof setup>>) => Promise<string>,
  bcl = true,
) => {
  const s = await setup();
  await s.seed(A);
  await s.login(A, s.clock.now - HOUR);
  const token = await mint(s);
  const r = bcl ? await s.postLogout(token) : await s.postEvent(token);
  expect(r.status).toBe(status);
  await s.settle();
  // nothing happened: no erasure, session intact, no job, rooms untouched
  expect(s.count("erased_subjects", A)).toBe(0);
  expect(s.count("sessions", A)).toBe(1);
  expect(s.count("lifecycle_jobs", A) + s.count("lifecycle_revokes", A)).toBe(0);
  expect(s.rooms.calls).toEqual([]);
  expect((s.db.query("SELECT COUNT(*) AS n FROM lifecycle_inbox").get() as { n: number }).n).toBe(
    0,
  );
  return r;
};

describe("token verification (real handler)", () => {
  test("a bad signature, wrong audience, wrong issuer, expired and not-yet-valid tokens are 400 with no effect", async () => {
    const forged = await rejects(400, async (s) =>
      (await s.t.logout(A)).replace(
        /(.)(.{10})$/,
        (_, c: string, tail: string) => `${c === "A" ? "B" : "A"}${tail}`,
      ),
    );
    expect(await forged.json()).toEqual({ error: "invalid_request" });
    await rejects(400, (s) => s.t.logout(A, { aud: "someone_else" }));
    await rejects(400, (s) => s.t.logout(A, { iss: "https://evil.test" }));
    await rejects(400, (s) => s.t.logout(A, { aud: [CLIENT_ID] }));
    await rejects(400, (s) => s.t.logout(A, { iat: s.sec() - 1000, exp: s.sec() - 700 }));
    await rejects(400, (s) => s.t.logout(A, { iat: s.sec() + 1000, exp: s.sec() + 1120 }));
    await rejects(400, (s) => s.t.logout(A, { exp: s.sec() + 100_000 })); // lifetime > 300 s
    await rejects(400, (s) => s.t.logout(A, {}, { kid: "unknown" }));
    await rejects(400, (s) => s.t.logout(A, {}, { alg: "none" }));
    await rejects(400, (s) => s.t.logout(A, { sid: "x" })); // forbidden claim
    await rejects(400, (s) => s.t.logout(A, { jti: "not-an-event-id" }));
    await rejects(400, (s) => s.t.logout("evil'; DROP TABLE sessions;--"));
    await rejects(400, async () => "a.b");
  });

  test("I3: each endpoint accepts exactly one token class; the SET endpoint reports an RFC 8935 error", async () => {
    await rejects(400, (s) => s.t.purge(A), true); // a purge SET at the logout endpoint
    const r = await rejects(400, (s) => s.t.logout(A), false); // a logout token at the events endpoint
    expect(await r.json()).toEqual({
      err: "invalid_request",
      description: "invalid security event token",
    });
    const wrongAud = await rejects(400, (s) => s.t.purge(A, { aud: "other" }), false);
    expect(await wrongAud.json()).toEqual({
      err: "invalid_audience",
      description: "invalid security event token",
    });
    // a SET carrying a top-level sub is refused (a logout validator must never see one as a purge)
    await rejects(400, (s) => s.t.purge(A, { sub: A }), false);
    // an ID token (typ JWT) is neither
    await rejects(
      400,
      (s) =>
        s.auth.signWith(
          { alg: "ES256", typ: "JWT", kid: "k1" },
          { iss: ISSUER, aud: CLIENT_ID, sub: A },
        ),
      false,
    );
  });

  test("body shape: wrong content type, two logout_token fields and a wrong SET content type are 400", async () => {
    const s = await setup();
    const token = await s.t.logout(A);
    expect(
      (await s.postLogout(token, { headers: { "content-type": "application/json" } })).status,
    ).toBe(400);
    expect(
      (await s.postLogout(token, { body: `logout_token=${token}&logout_token=${token}` })).status,
    ).toBe(400);
    expect((await s.postLogout(token, { body: "other=1" })).status).toBe(400);
    expect(
      (await s.postEvent(await s.t.purge(A), { headers: { "content-type": "text/plain" } })).status,
    ).toBe(400);
  });

  test("a JWKS outage is a retryable 503 (never a rejection that Auth would give up on)", async () => {
    const s = await setup();
    s.faults.authDown = true;
    expect((await s.postLogout(await s.t.logout(A))).status).toBe(503);
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(503);
    expect(s.count("erased_subjects", A)).toBe(0);
  });

  test("endpoint verification echoes the state and writes nothing; an unknown event is ignored with 202", async () => {
    const s = await setup();
    const r = await s.postEvent(await s.t.verify());
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ state: "s".repeat(30) });
    const unknown = await s.postEvent(
      await s.auth.signWith(
        { alg: "ES256", typ: "secevent+jwt", kid: "k1" },
        {
          iss: ISSUER,
          aud: CLIENT_ID,
          iat: s.sec(),
          exp: s.sec() + 120,
          jti: `evt_${"9".repeat(32)}`,
          toe: s.sec(),
          sub_id: { format: "iss_sub", iss: ISSUER, sub: A },
          events: { "https://example.test/other": {} },
        },
      ),
    );
    expect(unknown.status).toBe(202);
    expect((s.db.query("SELECT COUNT(*) AS n FROM lifecycle_inbox").get() as { n: number }).n).toBe(
      0,
    );
    expect((s.db.query("SELECT COUNT(*) AS n FROM erased_subjects").get() as { n: number }).n).toBe(
      0,
    );
  });
});

describe("back-channel logout (revocation)", () => {
  test("deletes sessions created at or before toe+60 s, keeps a newer login and the account's data, tells rooms revoke-only", async () => {
    const s = await setup();
    await s.seed(A);
    const old = await s.login(A, s.clock.now - HOUR);
    const edge = await s.login(A, (s.sec() + 60) * 1000); // exactly the cutoff: revoked
    const newer = await s.login(A, (s.sec() + 61) * 1000); // one ms past the 60 s allowance: survives
    const other = await s.login(B, s.clock.now - HOUR);
    const r = await s.postLogout(await s.t.logout(A));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
    await s.settle();
    expect(s.live(A)).toBe(1);
    expect(s.count("sessions", A)).toBe(3); // tombstoned, not deleted (R10 as amended)
    expect(
      s.db.query("SELECT COUNT(*) AS n FROM sessions WHERE sub = ? AND refresh_enc = ''").get(A),
    ).toEqual({ n: 2 });
    expect((await s.usage(old)).status).toBe(401);
    expect((await s.usage(edge)).status).toBe(401);
    expect((await s.usage(newer)).status).toBe(200);
    expect((await s.usage(other)).status).toBe(200); // another account is untouched
    expect(s.rooms.calls).toEqual([
      { sub: A, kind: "revoke", revokedBefore: (s.sec() + 60) * 1000 },
    ]);
    expect(s.count("room_pins", A)).toBe(1); // a revoke keeps pins (rooms of newer sessions survive)
    expect(s.count("quizzes", A)).toBe(1);
    expect(s.count("erased_subjects", A)).toBe(0);
    expect(s.db.query("SELECT done_at FROM lifecycle_revokes WHERE sub = ?").get(A)).toEqual({
      done_at: s.clock.now,
    });
  });

  test("replay: a redelivered event (same jti) is answered 200 and touches nothing, even after a newer login", async () => {
    const s = await setup();
    await s.login(A, s.clock.now - HOUR);
    const token = await s.t.logout(A);
    expect((await s.postLogout(token)).status).toBe(200);
    await s.settle();
    const later = await s.login(A, s.clock.now + 5 * 60_000); // created after the cutoff
    expect((await s.postLogout(token)).status).toBe(200); // replay inside the token's lifetime
    await s.settle();
    expect(s.live(A)).toBe(1);
    expect((await s.usage(later)).status).toBe(200);
    expect(s.rooms.calls).toHaveLength(1);
    expect(
      (
        s.db
          .query("SELECT COUNT(*) AS n FROM lifecycle_inbox WHERE jti = ?")
          .get(
            JSON.parse(atob((token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/")))
              .jti,
          ) as { n: number }
      ).n,
    ).toBe(1);
  });

  test("an unknown account is the cheap path: 200, no job, rooms never called (R7)", async () => {
    const s = await setup();
    const r = await s.postLogout(await s.t.logout("acct_nobody01"));
    expect(r.status).toBe(200);
    await s.settle();
    expect(s.count("lifecycle_revokes", "acct_nobody01")).toBe(0);
    expect(s.rooms.calls).toEqual([]);
  });

  test("an erased account gets no revoke job (the purge job covers rooms); a negative toe never sends a negative cutoff", async () => {
    const s = await setup();
    await s.login(A, s.clock.now - HOUR);
    await s.postLogout(await s.t.logout(A, { toe: -5_000_000 }));
    await s.settle();
    expect(s.rooms.calls).toEqual([{ sub: A, kind: "revoke", revokedBefore: 0 }]);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    s.rooms.calls.length = 0;
    await s.postLogout(await s.t.logout(A));
    await s.settle();
    expect(s.rooms.calls).toEqual([]);
  });

  test("rooms down: the revoke stays open (visible), the next cron delivers it; revoked_before only grows", async () => {
    const s = await setup();
    await s.login(A, s.clock.now - HOUR);
    s.rooms.mode = "down";
    expect((await s.postLogout(await s.t.logout(A))).status).toBe(200); // the session deletion is not waiting for rooms
    await s.settle();
    expect(s.live(A)).toBe(0);
    const open = () =>
      s.db
        .query("SELECT revoked_before, attempts, done_at FROM lifecycle_revokes WHERE sub = ?")
        .get(A) as { revoked_before: number; attempts: number; done_at: number | null };
    expect(open()).toMatchObject({ attempts: 1, done_at: null });
    expect(errors).toHaveBeenCalledWith("lifecycle_job_failed revoke rooms");
    // an older event never lowers the cutoff; a newer one raises it and reopens attempts
    const first = open().revoked_before;
    await s.postLogout(await s.t.logout(A, { toe: s.sec() - 1000 }));
    await s.settle();
    expect(open().revoked_before).toBe(first);
    s.clock.now += 30_000;
    await s.postLogout(await s.t.logout(A));
    await s.settle();
    expect(open().revoked_before).toBe(first + 30_000);
    s.rooms.mode = "ok";
    s.clock.now += 120_000; // past the backoff
    await s.cron();
    expect(open().done_at).not.toBeNull();
    expect(s.rooms.calls.at(-1)).toEqual({ sub: A, kind: "revoke", revokedBefore: first + 30_000 });
  });
});

describe("account purge (erasure)", () => {
  test("deleted account: sessions dead (410), rooms told to erase, pins, R2 objects and D1 rows removed, job done after the settle window", async () => {
    const s = await setup();
    const name = await s.seed(A);
    const cookie = await s.login(A, s.clock.now - HOUR);
    await s.seed(B);
    expect((await s.usage(cookie)).status).toBe(200);
    expect(await s.objects(A)).toBe(1);
    const r = await s.postEvent(await s.t.purge(A));
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({});
    await s.settle();
    expect(name).toBeTruthy();
    const gone = await s.usage(cookie);
    expect(gone.status).toBe(410);
    expect(await gone.json()).toEqual({ code: "ACCOUNT_GONE" });
    expect(s.count("erased_subjects", A)).toBe(1);
    expect(s.rooms.calls).toEqual([{ sub: A, kind: "erase" }]);
    for (const table of ["room_pins", "quizzes", "revisions", "media", "accounts"])
      expect(s.count(table, A)).toBe(0);
    expect(await s.objects(A)).toBe(0);
    // another account is untouched
    for (const table of ["room_pins", "quizzes", "revisions", "media", "accounts"])
      expect(s.count(table, B)).toBe(1);
    expect(await s.objects(B)).toBe(1);
    // the tombstoned session row stays (410, not 401) until its own expiry
    expect(s.count("sessions", A)).toBe(1);
    expect(s.job(A)).toEqual({ phase: "settle", cursor: "rooms" });
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)).toEqual({ phase: "done", cursor: "rooms" });
  });

  test("replay: the same event twice makes one job and one rooms call; a different event for the same account reopens nothing while it runs", async () => {
    const s = await setup();
    await s.seed(A);
    const token = await s.t.purge(A);
    expect((await s.postEvent(token)).status).toBe(202);
    expect((await s.postEvent(token)).status).toBe(202);
    await s.settle();
    expect(s.rooms.calls).toHaveLength(1);
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202); // a second jti for the same sub
    await s.settle();
    expect(s.count("lifecycle_jobs", A)).toBe(1);
  });

  test("a logout arriving AFTER the purge keeps the tombstoned sessions: the device still gets 410, not 401 (R9)", async () => {
    const s = await setup();
    const cookie = await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect((await s.postLogout(await s.t.logout(A))).status).toBe(200);
    await s.settle();
    expect(s.count("sessions", A)).toBe(1);
    expect((await s.usage(cookie)).status).toBe(410);
  });

  test("a logout BEFORE the purge: 401 SESSION_ENDED while only revoked, 410 ACCOUNT_GONE after the purge (R9 + amended R10)", async () => {
    const s = await setup();
    const cookie = await s.login(A, s.clock.now - HOUR);
    await s.postLogout(await s.t.logout(A));
    await s.settle();
    const ended = await s.usage(cookie);
    expect(ended.status).toBe(401);
    expect(await ended.json()).toEqual({ code: "SESSION_ENDED" });
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect((await s.usage(cookie)).status).toBe(410);
  });

  test("M1: an accounts row recreated by a late /changes after the D1 sweep is removed by the settle sweep", async () => {
    const s = await setup();
    await s.seed(A);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect(s.job(A)?.phase).toBe("settle");
    s.db.exec(`INSERT INTO accounts (sub, gen, created_at) VALUES ('${A}', 'late', 1)`); // ensureAccount past the gate
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.count("accounts", A)).toBe(0);
    expect(s.job(A)?.phase).toBe("done");
  });

  test("M2: a runner holding stale progress cannot overwrite a purge reopened meanwhile (compare-and-set)", async () => {
    const s = await setup();
    await s.seed(A);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    s.clock.now += SETTLE_MS;
    // the settle sweep lists R2; at that moment a restore-replayed purge reopens the job
    s.faults.onList = () => {
      s.faults.onList = null;
      s.db.exec(`UPDATE lifecycle_jobs SET phase = 'r2', cursor = NULL WHERE sub = '${A}'`);
    };
    await s.cron();
    expect(s.job(A)).toEqual({ phase: "r2", cursor: null }); // not overwritten with "done"
    s.rooms.calls.length = 0;
    await s.cron(); // and the reopened job then runs from the start
    expect(s.rooms.calls).toEqual([{ sub: A, kind: "erase" }]);
  });

  test("M3: one budget is shared by every job of a run, and a failing bookkeeping write never throws", async () => {
    const s = await setup();
    s.rooms.mode = "down";
    for (const sub of ["acct_stuck001", "acct_stuck002", "acct_stuck003"]) {
      await s.login(sub, s.clock.now - HOUR);
      await s.postEvent(await s.t.purge(sub));
    }
    await s.settle();
    s.rooms.calls.length = 0;
    s.db.exec("UPDATE lifecycle_jobs SET next_at = 0"); // past the backoff
    // 1 select of the open list + (1 select + 2 rooms) of the first job = 4: nothing is left for the others
    await runLifecycleJobs(
      jobDeps(s.env, () => s.clock.now),
      new Budget(4),
    );
    expect(s.rooms.calls).toHaveLength(1);
    const deps = jobDeps(s.env, () => s.clock.now);
    const flaky = {
      ...deps,
      db: {
        ...deps.db,
        prepare: (sql: string) => {
          if (sql.includes("SET updated_at")) throw new Error("d1 down");
          return deps.db.prepare(sql);
        },
      },
    };
    expect(await runPurge(flaky, "acct_stuck001")).toBe(false);
  });

  test("M4: lifecycle jobs run even when GC / the tombstone prune throws", async () => {
    const s = await setup();
    await s.seed(A);
    s.faults.r2Delete = true;
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect(s.job(A)?.phase).toBe("r2");
    s.faults.r2Delete = false;
    s.db.exec("UPDATE lifecycle_jobs SET next_at = 0"); // past the backoff (runCron reads the real clock)
    const real = s.env.DB;
    const broken: Env = {
      ...s.env,
      DB: {
        ...real,
        prepare: (sql: string) => {
          if (sql.includes("tomb_floor_seq")) throw new Error("prune down");
          return real.prepare(sql);
        },
      },
    };
    await expect(runCron(broken, { waitUntil: () => undefined })).rejects.toThrow("prune down");
    expect(await s.objects(A)).toBe(0);
    expect(s.job(A)?.phase).toBe("settle");
  });

  test("M6: an unparsable APP_ORIGIN is unconfigured (404 on the receiver), never a 500", async () => {
    const s = await setup();
    const env = { ...s.env, APP_ORIGIN: "not a url" };
    expect((await s.postLogout(await s.t.logout(A), {}, env)).status).toBe(404);
    expect((await s.app.request(`${APP}/nope`, {}, env)).status).toBe(404);
  });

  test("stuck accounts never starve the cron: three accounts whose rooms always fail do not block a healthy job's settle sweep", async () => {
    const s = await setup();
    s.rooms.mode = "down";
    const stuck = ["acct_stuck001", "acct_stuck002", "acct_stuck003"];
    for (const sub of stuck) {
      await s.login(sub, s.clock.now - HOUR);
      await s.postEvent(await s.t.purge(sub));
      s.clock.now += 1000;
    }
    await s.settle();
    await s.login(A, s.clock.now - HOUR);
    s.clock.now += 1000; // the healthy job is the NEWEST: the oldest three are the stuck ones
    s.rooms.mode = "ok";
    await s.postEvent(await s.t.purge(A)); // healthy
    await s.settle();
    s.rooms.mode = "down";
    for (const sub of stuck) await s.postLogout(await s.t.logout(sub)); // ignored: erased
    s.rooms.calls.length = 0;
    s.clock.now += SETTLE_MS;
    // each stuck job backs off after its failure, so the healthy one is reached within a few runs
    for (let run = 0; run < 4; run += 1) await s.cron();
    expect(s.job(A)?.phase).toBe("done");
    for (const sub of stuck) expect(s.job(sub)?.cursor).toBeNull();
  });

  test("an unknown account is the cheap path: erased_subjects only (no re-signup), no job, rooms never called (R7)", async () => {
    const s = await setup();
    const r = await s.postEvent(await s.t.purge("acct_nobody01"));
    expect(r.status).toBe(202);
    await s.settle();
    expect(s.count("erased_subjects", "acct_nobody01")).toBe(1);
    expect(s.count("lifecycle_jobs", "acct_nobody01")).toBe(0);
    expect(s.rooms.calls).toEqual([]);
  });

  test("ordering: a failed R2 delete keeps the D1 rows (the trace) and the job open; the retry finishes R2 first, then D1", async () => {
    const s = await setup();
    await s.seed(A);
    s.faults.r2Delete = true;
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
    await s.settle();
    expect(await s.objects(A)).toBe(1);
    for (const table of ["quizzes", "revisions", "media", "accounts"])
      expect(s.count(table, A)).toBe(1);
    expect(s.job(A)).toEqual({ phase: "r2", cursor: "rooms" }); // rooms did not wait for it
    expect(errors).toHaveBeenCalledWith("lifecycle_job_failed purge r2");
    s.faults.r2Delete = false;
    s.clock.now += 120_000; // past the backoff
    await s.cron();
    expect(await s.objects(A)).toBe(0);
    for (const table of ["quizzes", "revisions", "media", "accounts"])
      expect(s.count(table, A)).toBe(0);
    expect(s.job(A)?.phase).toBe("settle");
  });

  test("ROOMS unbound or failing never blocks erasure, but the job stays open and visible until rooms succeeds", async () => {
    for (const mode of ["unbound", "down", "failed"] as const) {
      const s = await setup();
      if (mode !== "unbound") s.rooms.mode = mode;
      if (mode === "unbound") delete (s.env as { ROOMS?: unknown }).ROOMS;
      await s.seed(A);
      await s.postEvent(await s.t.purge(A));
      await s.settle();
      expect(await s.objects(A)).toBe(0);
      expect(s.count("quizzes", A)).toBe(0);
      s.clock.now += SETTLE_MS;
      await s.cron();
      expect(s.job(A)).toEqual({ phase: "settle", cursor: null }); // not done: rooms never confirmed
      expect(errors).toHaveBeenCalledWith("lifecycle_job_failed purge rooms");
      for (const call of errors.mock.calls) expect(String(call[0])).not.toContain(A); // no sub in logs (I8)
      // the second deploy / recovery: rooms answers, the next cron finishes
      s.rooms.mode = "ok";
      s.clock.now += 120_000; // past the backoff
      (s.env as { ROOMS?: RoomsLifecycle }).ROOMS = {
        accountRemoved: async (i) => (s.rooms.calls.push(i), { rooms: 1, closed: 1, failed: 0 }),
      };
      await s.cron();
      expect(s.job(A)).toEqual({ phase: "done", cursor: "rooms" });
      errors.mockClear();
    }
  });

  test("the final R2 sweep catches an upload that raced the erase (R2 is written before its guarded D1 insert)", async () => {
    const s = await setup();
    await s.seed(A);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    const prefix = await accountPrefix(A);
    s.blob.objects.set(`${prefix}m/late.png`, PNG); // a request that passed the gate before the erase
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(await s.objects(A)).toBe(0);
    expect(s.job(A)?.phase).toBe("done");
  });

  test("a bounded run resumes: more than one page of R2 objects and D1 rows are cleared across cron runs", async () => {
    const s = await setup();
    await s.seed(A);
    const prefix = await accountPrefix(A);
    for (let i = 0; i < 2500; i += 1) s.blob.objects.set(`${prefix}m/${i}.png`, PNG);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    for (let i = 0; i < 5 && (await s.objects(A)) > 0; i += 1) await s.cron();
    expect(await s.objects(A)).toBe(0);
  });

  test("a purge replayed after a D1 restore (new event, finished job) reopens the job and erases what came back", async () => {
    const s = await setup();
    await s.seed(A);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("done");
    // restore brings data back
    s.db.exec(`INSERT INTO accounts (sub, gen, created_at) VALUES ('${A}', 'g', 1)`);
    s.blob.objects.set(`${await accountPrefix(A)}m/back.png`, PNG);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect(s.count("accounts", A)).toBe(0);
    expect(await s.objects(A)).toBe(0);
    expect(s.rooms.calls.filter((c) => c.kind === "erase")).toHaveLength(2);
  });

  test("an erased account cannot be revived through the library API (no new account row, writes refused)", async () => {
    const s = await setup();
    const cookie = await s.login(A, s.clock.now - HOUR);
    await s.seed(A);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    const put = await s.app.request(
      `${APP}/api/library/v1/quizzes/${uidOf(2)}?gen=x`,
      { method: "PUT", headers: { cookie, origin: APP, "x-mq-csrf": "1" }, body: "{}" },
      s.env,
    );
    expect(put.status).toBe(410);
    expect(s.count("accounts", A)).toBe(0);
  });
});

const PEPPER = `v1:${Buffer.alloc(32, 1).toString("base64url")}`;
const PEPPER_V2 = `v2:${Buffer.alloc(32, 2).toString("base64url")}`;
const prod = (e: Env, over: Partial<Env> = {}): Env => ({
  ...e,
  ENVIRONMENT: "production",
  ERASURE_PEPPER: PEPPER,
  ...over,
});

describe("R7 host rule (exact)", () => {
  const RECEIVER = ["/oidc/backchannel-logout", "/oidc/security-events"];
  const APPLIKE = ["/api/library/v1/usage", "/api/auth/session", "/nope"];

  test("every host x path combination: app host = app paths only, lifecycle host = the two receiver paths only, anything else 404", async () => {
    const s = await setup();
    const status = async (host: string, path: string): Promise<number> =>
      (await s.app.request(`${host}${path}`, { method: "POST", body: "x" }, s.env)).status;
    for (const path of RECEIVER) {
      expect(await status(APP, path)).toBe(404); // receiver path on the app host
      expect(await status(LC, path)).not.toBe(404); // the one allowed place
      expect(await status("https://other.test", path)).toBe(404); // unknown host
    }
    for (const path of APPLIKE) {
      expect(await status(LC, path)).toBe(404); // app paths on the lifecycle host
      expect(await status("https://other.test", path)).toBe(404);
    }
    expect(await status(APP, "/api/library/v1/usage")).not.toBe(404);
    // host comparison is exact: a look-alike or a port-suffixed host is another host
    expect(await status("https://lc.test.evil.test", RECEIVER[0] ?? "")).toBe(404);
    expect(await status("https://app.test:8443", "/api/library/v1/usage")).toBe(404);
  });

  test("the lifecycle host equal to the app host is a configuration error in production (503), never a shared host", async () => {
    const s = await setup();
    const env = prod(s.env, { LIFECYCLE_ORIGIN: APP });
    expect((await s.postLogout(await s.t.logout(A), {}, env)).status).toBe(503);
    expect(errors).toHaveBeenCalledWith("config_invalid LIFECYCLE_ORIGIN");
  });
});

describe("production fails closed on invalid or missing required config", () => {
  const BREAK: [string, Partial<Env>][] = [
    ["APP_ORIGIN", { APP_ORIGIN: "not a url" }],
    ["APP_ORIGIN", { APP_ORIGIN: "http://app.test" }],
    ["LIFECYCLE_ORIGIN", { LIFECYCLE_ORIGIN: "nonsense" }],
    ["AUTH_ISSUER", { AUTH_ISSUER: "" }],
    ["OIDC_CLIENT_SECRET", { OIDC_CLIENT_SECRET: "" }],
    ["BFF_TOKEN_KEY", { BFF_TOKEN_KEY: "" }],
    ["ERASURE_PEPPER", { ERASURE_PEPPER: "" }],
    ["ERASURE_PEPPER", { ERASURE_PEPPER: "v1:tooshort" }],
    ["APP_ORIGIN", { APP_ORIGIN: "https://user:pw@quiz.test" }],
    ["APP_ORIGIN", { APP_ORIGIN: "https://quiz.test/" }],
    ["APP_ORIGIN", { APP_ORIGIN: "https://quiz.test/?x=1" }],
  ];

  test.each(BREAK)(
    "%s invalid: /api/* and both receivers answer 503 MISCONFIGURED and the log names the variable",
    async (name, over) => {
      const s = await setup();
      const env = prod(s.env, over);
      for (const [host, path] of [
        [APP, "/api/library/v1/usage"],
        [APP, "/api/auth/session"],
        [LC, "/oidc/backchannel-logout"],
        [LC, "/oidc/security-events"],
      ] as const) {
        errors.mockClear();
        const r = await s.app.request(`${host}${path}`, { method: "POST", body: "x" }, env);
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({ code: "MISCONFIGURED" });
        expect(String(errors.mock.calls[0]?.[0])).toContain(`config_invalid`);
        expect(String(errors.mock.calls[0]?.[0])).toContain(name);
      }
    },
  );

  test("RPC entrypoints fail closed too (they bypass the fetch middleware)", async () => {
    const { requireConfigured } = await import("./worker");
    const s = await setup();
    expect(() => requireConfigured(prod(s.env))).not.toThrow();
    expect(() => requireConfigured(prod(s.env, { ERASURE_PEPPER: "" }))).toThrow();
    expect(() => requireConfigured({ ...s.env, ENVIRONMENT: "test" })).not.toThrow();
  });

  test("a missing ERASURE_PEPPER is never papered over with raw subs in production", async () => {
    const s = await setup();
    const { ERASURE_PEPPER: _drop, ...rest } = prod(s.env);
    const r = await s.postEvent(await s.t.purge(A), {}, rest as Env);
    expect(r.status).toBe(503);
    expect(s.count("erased_subjects", A)).toBe(0);
  });

  test("the log never carries a value", async () => {
    const s = await setup();
    await s.app.request(`${APP}/api/x`, {}, prod(s.env, { APP_ORIGIN: "SECRET-looking value" }));
    for (const call of errors.mock.calls) expect(String(call[0])).not.toContain("SECRET");
  });

  test("a fully valid production config serves normally", async () => {
    const s = await setup();
    const r = await s.postLogout(await s.t.logout(A), {}, prod(s.env));
    expect(r.status).toBe(200);
  });

  test("local dev (ENVIRONMENT test or development) keeps the relaxed behaviour", async () => {
    const s = await setup();
    for (const environment of ["test", "development"]) {
      // no ERASURE_PEPPER, no LIFECYCLE_ORIGIN, unparsable APP_ORIGIN: still never a 503
      const env = { ...s.env, ENVIRONMENT: environment, APP_ORIGIN: "not a url" };
      delete (env as { LIFECYCLE_ORIGIN?: string }).LIFECYCLE_ORIGIN;
      const r = await s.app.request(`${APP}/nope`, {}, env);
      expect(r.status).toBe(404);
    }
    const dev = { ...s.env, ENVIRONMENT: "development" };
    expect((await s.postLogout(await s.t.logout(A), {}, dev)).status).toBe(200);
  });

  test("an unknown ENVIRONMENT value is production, not dev", async () => {
    const s = await setup();
    const r = await s.app.request(
      `${APP}/api/library/v1/usage`,
      {},
      prod(s.env, { ENVIRONMENT: "staging", APP_ORIGIN: "x" }),
    );
    expect(r.status).toBe(503);
  });
});

describe("erased_subjects holds a keyed, non-reversible id", () => {
  test("a purge records HMAC(sub), never the raw sub; the account stays gone; lookups survive pepper rotation", async () => {
    const s = await setup({ ERASURE_PEPPER: PEPPER });
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    const rows = s.db.query("SELECT sub FROM erased_subjects").all() as { sub: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sub).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(rows[0]?.sub).not.toContain("alice");
    // erased: the library refuses the account (410), looked up by recomputing the id
    const cookie = await s.login(A, s.clock.now - HOUR);
    expect((await s.usage(cookie)).status).toBe(410);
    // rotation: v2 is newest, v1 still recognised; the id is per-sub and per-key
    const rotated = { ...s.env, ERASURE_PEPPER: `${PEPPER_V2},${PEPPER}` };
    expect((await s.usage(cookie)).status).toBe(410);
    expect(
      (await s.app.request(`${APP}/api/library/v1/usage`, { headers: { cookie } }, rotated)).status,
    ).toBe(410);
    const { hmacErasure } = await import("./erasure");
    const e1 = hmacErasure(PEPPER);
    const e2 = hmacErasure(`${PEPPER_V2},${PEPPER}`);
    expect(await e1?.record(A)).toBe(rows[0]?.sub ?? "");
    expect(await e1?.record(A)).not.toBe(await e1?.record(B));
    expect(JSON.parse((await e2?.lookup(A)) ?? "[]")).toContain(rows[0]?.sub);
    expect(await e2?.record(A)).toMatch(/^v2:/);
    expect(hmacErasure("v1:short")).toBeNull();
    expect(hmacErasure(undefined)).toBeNull();
    expect(hmacErasure(`${PEPPER},${PEPPER}`)).toBeNull(); // duplicate kid
  });

  test("a different pepper does NOT recognise the record (the id is keyed, not a plain hash)", async () => {
    const { hmacErasure } = await import("./erasure");
    const a = hmacErasure(PEPPER);
    const b = hmacErasure(PEPPER_V2);
    expect(JSON.parse((await b?.lookup(A)) ?? "[]")).not.toContain(await a?.record(A));
  });
});

const jobRow = (s: Awaited<ReturnType<typeof setup>>) =>
  s.db
    .query("SELECT attempts, next_at, parked_at FROM lifecycle_jobs WHERE kind = 'purge'")
    .get() as { attempts: number; next_at: number; parked_at: number | null };

describe("operating behaviour: backoff, escalation, counts, requeue, honest status", () => {
  test("a failing job backs off exponentially (bounded), is skipped until due, then parks after N failures and still retries (slower)", async () => {
    const s = await setup();
    s.rooms.mode = "down";
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    const delays: number[] = [];
    let prevAt = s.clock.now;
    for (let i = 1; i <= 16; i += 1) {
      const row = jobRow(s);
      expect(row.attempts).toBe(i);
      delays.push(row.next_at - s.clock.now);
      // not due: a cron run now changes nothing
      s.rooms.calls.length = 0;
      await s.cron();
      expect(s.rooms.calls).toHaveLength(0);
      prevAt = row.next_at;
      s.clock.now = row.next_at;
      await s.cron();
    }
    expect(prevAt).toBeGreaterThan(0);
    expect(delays[0]).toBe(60_000);
    expect(delays[1]).toBe(120_000);
    expect(Math.max(...delays.slice(0, 13))).toBeLessThanOrEqual(6 * HOUR); // bounded
    expect(delays[9]).toBe(6 * HOUR);
    expect(jobRow(s).parked_at).not.toBeNull(); // parked after PARK_AFTER failures...
    expect(delays[15]).toBe(24 * HOUR); // ...retrying daily, never given up
    expect(
      errors.mock.calls.some((c: unknown[]) =>
        String(c[0]).startsWith("lifecycle_job_escalated purge"),
      ),
    ).toBe(true);
    // recovery: rooms back, the parked job finishes and the park state clears
    s.rooms.mode = "ok";
    s.clock.now = jobRow(s).next_at + SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.cursor).toBe("rooms");
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("done");
  });

  test("lifecycle_status logs counts by state and the oldest age only, never a sub or id", async () => {
    const s = await setup();
    s.rooms.mode = "down";
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.login(B, s.clock.now - HOUR);
    await s.postLogout(await s.t.logout(B));
    await s.settle();
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    log.mockClear();
    s.clock.now += 5 * 60_000;
    s.db.exec("UPDATE lifecycle_jobs SET next_at = 0; UPDATE lifecycle_revokes SET next_at = 0");
    await s.cron();
    const line = String(
      log.mock.calls.find((c) => String(c[0]).startsWith("lifecycle_status"))?.[0],
    );
    expect(line).toContain("purge_pending=1");
    expect(line).toContain("purge_failing=1");
    expect(line).toContain("revoke_pending=1");
    expect(line).toMatch(/purge_oldest_s=\d+/);
    expect(line).not.toContain("alice");
    expect(line).not.toContain("bobby");
    expect(line).not.toContain("job_");
  });

  test("operator requeue makes every open job due now and restarts the streak; it touches no finished job", async () => {
    const { REQUEUE_SQL } = await import("./lifecycle/jobs");
    const s = await setup();
    s.rooms.mode = "down";
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.login(B, s.clock.now - HOUR);
    await s.postLogout(await s.t.logout(B));
    await s.settle();
    s.db.exec("UPDATE lifecycle_jobs SET attempts = 14, parked_at = 1, next_at = 9e15");
    s.db.exec("UPDATE lifecycle_revokes SET attempts = 14, parked_at = 1, next_at = 9e15");
    for (const q of REQUEUE_SQL) s.db.exec(q);
    expect(jobRow(s)).toEqual({ attempts: 0, next_at: 0, parked_at: null });
    expect(s.db.query("SELECT attempts, next_at, parked_at FROM lifecycle_revokes").get()).toEqual({
      attempts: 0,
      next_at: 0,
      parked_at: null,
    });
    s.db.exec("UPDATE lifecycle_jobs SET phase = 'done', attempts = 3");
    for (const q of REQUEUE_SQL) s.db.exec(q);
    expect(jobRow(s).attempts).toBe(3); // done jobs are left alone
  });

  test("an account is never reported erased while cleanup is unfinished", async () => {
    const { erasureStatus } = await import("./lifecycle/jobs");
    const s = await setup();
    const d = jobDeps(s.env, () => s.clock.now);
    expect(await erasureStatus(d.db, rawErasure, A)).toBe("none");
    s.rooms.mode = "down";
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect(await erasureStatus(d.db, rawErasure, A)).toBe("pending"); // recorded, rooms unconfirmed
    s.rooms.mode = "ok";
    s.clock.now += SETTLE_MS + 120_000;
    await s.cron();
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("done");
    expect(await erasureStatus(d.db, rawErasure, A)).toBe("complete");
    expect(await erasureStatus(d.db, rawErasure, B)).toBe("none");
  });
});

/** Runs the cron with every D1/R2/rooms/fetch call counted; returns the count. */
async function countedCron(s: Awaited<ReturnType<typeof setup>>): Promise<number> {
  let ops = 0;
  const count = <T extends object>(o: T, names: string[]): T =>
    new Proxy(o, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === "function"
          ? (...a: unknown[]) => {
              if (names.includes(String(k))) ops += 1;
              return (v as (...x: unknown[]) => unknown).apply(t, a);
            }
          : v;
      },
    });
  if (!s.env.BLOB) throw new Error("expected media fixture");
  const realDb = s.env.DB;
  const db = {
    prepare: (sql: string) => {
      const wrap = (st: ReturnType<typeof realDb.prepare>): typeof st => {
        const c = count(st, ["run", "first", "all"]);
        return new Proxy(c, {
          get(t, k, r) {
            if (k === "bind") return (...a: unknown[]) => wrap(st.bind(...a));
            return Reflect.get(t, k, r) as unknown;
          },
        });
      };
      return wrap(realDb.prepare(sql));
    },
    batch: (stmts: Parameters<typeof realDb.batch>[0]) => {
      ops += 1;
      return realDb.batch(stmts);
    },
  };
  const env: Env = {
    ...s.env,
    DB: db as Env["DB"],
    BLOB: count(s.env.BLOB, ["put", "get", "list", "delete"]),
    ROOMS: count(s.env.ROOMS as RoomsLifecycle, ["accountRemoved"]),
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    ops += 1;
    return new Response("no", { status: 503 });
  }) as unknown as typeof fetch;
  try {
    await runCron(env, { waitUntil: () => undefined });
  } finally {
    globalThis.fetch = realFetch;
  }
  return ops;
}

describe("one shared cron budget stays under the 50-subrequest limit in the worst case", () => {
  const CRON_BUDGET_P = import("./worker").then((m) => m.CRON_BUDGET);
  test("ceilings add up: lifecycle + revocation + housekeeping never exceed the budget, and the budget leaves headroom", async () => {
    const { CRON_BUDGET, CRON_LIFECYCLE_CAP, CRON_REVOKE_CAP } = await import("./worker");
    expect(CRON_BUDGET).toBeLessThanOrEqual(48);
    expect(CRON_LIFECYCLE_CAP + CRON_REVOKE_CAP).toBeLessThanOrEqual(CRON_BUDGET);
    // deletion/revocation is reserved first: housekeeping never takes from their ceilings
    const b = new Budget(CRON_BUDGET);
    const life = b.scope(CRON_LIFECYCLE_CAP);
    while (life.take());
    const rev = b.scope(CRON_REVOKE_CAP);
    while (rev.take());
    expect(b.remaining()).toBe(CRON_BUDGET - CRON_LIFECYCLE_CAP - CRON_REVOKE_CAP);
  });

  test("measured: a maximally loaded cron (many due jobs, 12 failing revocations, GC backlog) performs <= CRON_BUDGET D1/R2/rooms/fetch calls", async () => {
    const s = await setup();
    s.rooms.mode = "down";
    const subs = Array.from({ length: 6 }, (_, i) => `acct_load0${i}xx`);
    for (const sub of subs) {
      await s.login(sub, s.clock.now - HOUR);
      await s.postEvent(await s.t.purge(sub));
      await s.postLogout(await s.t.logout(sub));
    }
    await s.settle();
    s.db.exec(`UPDATE lifecycle_jobs SET next_at = 0, created_at = created_at - ${SETTLE_MS * 2}`);
    s.db.exec("UPDATE lifecycle_revokes SET next_at = 0");
    const { createKeyring } = await import("./bff/crypto");
    const ring = await createKeyring(s.env.BFF_TOKEN_KEY ?? "");
    const enc = (await ring?.encrypt("rt")) ?? "";
    for (let i = 0; i < 12; i += 1)
      s.db.exec(
        `INSERT INTO pending_revocations (id, refresh_enc, attempts, next_at) VALUES ('r${i}', '${enc}', 0, 0)`,
      );
    await s.seed(B);
    s.db.exec("UPDATE media SET created_at = 1");
    s.db.exec("DELETE FROM media_refs");
    const ops = await countedCron(s);
    expect(ops).toBeGreaterThan(30); // the load really was heavy
    expect(ops).toBeLessThanOrEqual(await CRON_BUDGET_P);
  });

  test("measured: revoke-heavy load (no purges, 3 failing revokes, 12 pending token revocations, 12 media for GC) stays within the budget and GC still runs", async () => {
    const s = await setup();
    s.rooms.mode = "down";
    for (const sub of ["acct_rev00xx", "acct_rev01xx", "acct_rev02xx"]) {
      await s.login(sub, s.clock.now - HOUR);
      await s.postLogout(await s.t.logout(sub));
    }
    s.db.exec("UPDATE lifecycle_revokes SET next_at = 0");
    const { createKeyring } = await import("./bff/crypto");
    const ring = await createKeyring(s.env.BFF_TOKEN_KEY ?? "");
    const enc = (await ring?.encrypt("rt")) ?? "";
    for (let i = 0; i < 12; i += 1)
      s.db.exec(
        `INSERT INTO pending_revocations (id, refresh_enc, attempts, next_at) VALUES ('r${i}', '${enc}', 0, 0)`,
      );
    for (let i = 0; i < 12; i += 1) await s.seed(`acct_gc${String(i).padStart(2, "0")}xx`);
    s.db.exec("UPDATE media SET created_at = 1, gc_at = 1");
    s.db.exec("DELETE FROM media_refs");
    s.db.exec("DELETE FROM room_pins");
    const before = (s.db.query("SELECT COUNT(*) AS n FROM media").get() as { n: number }).n;
    expect(before).toBeGreaterThanOrEqual(10);
    const ops = await countedCron(s);
    expect(ops).toBeGreaterThan(20);
    expect(ops).toBeLessThanOrEqual(await CRON_BUDGET_P);
    const after = (s.db.query("SELECT COUNT(*) AS n FROM media").get() as { n: number }).n;
    expect(after).toBeLessThan(before); // GC ran (its final R2 delete is charged inside its own reservation)
  });

  test("measured: public library load (due erased listings with media, heavy reports, ledger entries, purge jobs) + lifecycle load stays within the budget", async () => {
    const { putLedger } = await import("./public/ledger");
    const s = await setup({ PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    s.rooms.mode = "down";
    for (let i = 0; i < 4; i += 1) {
      const sub = `acct_pub0${i}xx`;
      await s.login(sub, s.clock.now - HOUR);
      await s.postEvent(await s.t.purge(sub));
    }
    await s.settle();
    s.db.exec(`UPDATE lifecycle_jobs SET next_at = 0, created_at = created_at - ${SETTLE_MS * 2}`);
    // 40 listings due for purge (half own R2 objects), 12 live rows over the report weight, 9 ledger entries
    for (let i = 0; i < 40; i += 1) {
      listing(s, `pd${i}`, `acct_old${i}`);
      s.db.exec(
        `UPDATE pub_listings SET state = 'erased', purge_after = 1, has_media = ${i % 2} WHERE pid = 'pd${i}'`,
      );
      if (i % 2)
        await s.blob.put(`pub/pd${i}/1/m/x`, new Uint8Array([1]), await hexOf(new Uint8Array([1])));
    }
    for (let i = 0; i < 12; i += 1) {
      listing(s, `ph${i}`, `acct_hv${i}`);
      s.db.exec(
        `UPDATE pub_listings SET report_weight = 1000, open_reports = 1 WHERE pid = 'ph${i}'`,
      );
    }
    for (let i = 0; i < 9; i += 1)
      await putLedger(
        s.blob,
        {
          action: "takedown",
          at: s.clock.now - i * 1000,
          to: "removed",
          pids: [`ph${i}`, `ph${i + 1}`],
          from: ["live"],
          base: {},
          pa: 1,
        },
        `0000000${i}`,
      );
    for (let i = 0; i < 40; i += 1)
      s.db.exec(
        `INSERT INTO lifecycle_jobs (id, kind, sub, phase, created_at, updated_at) VALUES ('old${i}', 'purge', 'acct_hist${i}', 'done', 1, ${i + 1})`,
      );
    const ops = await countedCron(s);
    expect(ops).toBeGreaterThan(30);
    expect(ops).toBeLessThanOrEqual(await CRON_BUDGET_P);
  });

  test("measured: a busy ledger hour (30 entries) still replays some entries, runs the weight check and the retention deletes within the budget", async () => {
    const { putLedger } = await import("./public/ledger");
    const s = await setup({ PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    for (let i = 0; i < 30; i += 1) {
      listing(s, `pl${i}`, `acct_led${i}`);
      await putLedger(
        s.blob,
        {
          action: "takedown",
          at: s.clock.now - 30_000 + i,
          to: "removed",
          pids: [`pl${i}`],
          from: ["live"],
          base: { [`pl${i}`]: 1 },
          pa: 1,
        },
        i.toString(16).padStart(8, "0"),
      );
    }
    listing(s, "heavy", "acct_heavy");
    s.db.exec("UPDATE pub_listings SET report_weight = 1000, open_reports = 1 WHERE pid = 'heavy'");
    s.db.exec(
      "INSERT INTO pub_mod_log (id, pid, action, reason, actor_kh, at) VALUES ('old', 'x', 'a', 'r', 'kh', 1)",
    );
    const ops = await countedCron(s);
    expect(ops).toBeLessThanOrEqual(await CRON_BUDGET_P);
    const removed = (
      s.db.query("SELECT COUNT(*) AS n FROM pub_listings WHERE state = 'removed'").get() as {
        n: number;
      }
    ).n;
    expect(removed).toBeGreaterThan(0); // replayed, not just downloaded
    expect(removed).toBeLessThanOrEqual(5); // capped
    expect(state(s, "heavy")?.state).toBe("review"); // weight check ran
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_mod_log WHERE id = 'old'").get()).toEqual({
      n: 0,
    }); // retention delete ran
  });

  test("measured: with no lifecycle load the public cron makes real progress inside the budget and resumes next run", async () => {
    const s = await setup({ PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    for (let i = 0; i < 60; i += 1) {
      listing(s, `pd${i}`, `acct_old${i}`);
      s.db.exec(`UPDATE pub_listings SET state = 'erased', purge_after = 1 WHERE pid = 'pd${i}'`);
    }
    const left = () =>
      (s.db.query("SELECT COUNT(*) AS n FROM pub_listings").get() as { n: number }).n;
    const ops = await countedCron(s);
    expect(ops).toBeLessThanOrEqual(await CRON_BUDGET_P);
    const after1 = left();
    expect(after1).toBeLessThan(60);
    expect(after1).toBeGreaterThan(0); // 20 per run at most: the rest waits for the next hour
    await countedCron(s);
    expect(left()).toBeLessThan(after1);
  });
});

const listing = (s: Awaited<ReturnType<typeof setup>>, pid: string, sub: string) =>
  s.db.exec(
    `INSERT INTO pub_listings (pid, publisher_sub, src_uid, state, visibility, title, category, language, created_at, published_at, updated_at)
     VALUES ('${pid}', '${sub}', 'q_${pid}', 'live', 'public', 'T ${pid}', 'general', 'en', 1, 1, 1)`,
  );
const discover = async (s: Awaited<ReturnType<typeof setup>>) =>
  (await (await s.app.request(`${APP}/api/library/public/v1/discover`, {}, s.env)).json()) as {
    items: { pid: string }[];
  };
const state = (s: Awaited<ReturnType<typeof setup>>, pid: string) =>
  s.db.query("SELECT state, publisher_sub FROM pub_listings WHERE pid = ?").get(pid) as {
    state: string;
    publisher_sub: string;
  };

describe("public library under the keyed erasure record (real ERASURE_PEPPER)", () => {
  test("a purge un-serves the publisher's listings in Phase A and the job clears the identity; erased_subjects holds no raw sub", async () => {
    const s = await setup({ ERASURE_PEPPER: PEPPER, PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    await s.login(A, s.clock.now - HOUR);
    listing(s, "pa", A);
    listing(s, "pb", B);
    s.db.exec(`INSERT INTO pub_publishers (sub, created_at) VALUES ('${A}', 1)`);
    expect((await discover(s)).items.map((i) => i.pid).toSorted()).toEqual(["pa", "pb"]);
    await s.postEvent(await s.t.purge(A));
    // Phase A (receiver batch) already did it, before any job step ran
    expect(state(s, "pa")).toEqual({ state: "erased", publisher_sub: "" });
    expect((await discover(s)).items.map((i) => i.pid)).toEqual(["pb"]);
    await s.settle();
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_publishers WHERE sub = ?").get(A)).toEqual({
      n: 0,
    });
    expect(state(s, "pb")).toMatchObject({ state: "live", publisher_sub: B });
    const rows = s.db.query("SELECT sub FROM erased_subjects").all() as { sub: string }[];
    expect(rows.map((r) => r.sub.slice(0, 3))).toEqual(["v1:"]);
  });

  test("a listing resurrected while the (retained) purge job row exists is hidden at once and re-erased by the replayed purge", async () => {
    // NOT a full restore: the job row survives. A real rollback also rolls the job row back (next test).
    const s = await setup({ ERASURE_PEPPER: PEPPER, PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("done");
    listing(s, "pr", A);
    expect((await discover(s)).items.map((i) => i.pid)).toEqual([]);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect(state(s, "pr")).toEqual({ state: "erased", publisher_sub: "" });
  });

  test("a real rollback (erasure record, job row and inbox all gone): the listing is public until Auth's replayed purge arrives, then erased", async () => {
    const s = await setup({ ERASURE_PEPPER: PEPPER, PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    await s.login(A, s.clock.now - HOUR);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    for (const t of ["erased_subjects", "lifecycle_jobs", "lifecycle_inbox", "pub_listings"])
      s.db.exec(`DELETE FROM ${t}`);
    listing(s, "pr", A); // the database as it was before the purge
    // Nothing links the row to the erasure any more: this is the window the runbook must close.
    expect((await discover(s)).items.map((i) => i.pid)).toEqual(["pr"]);
    await s.postEvent(await s.t.purge(A)); // a freshly minted SET (an old one is rejected by token.ts)
    await s.settle();
    expect(state(s, "pr")).toEqual({ state: "erased", publisher_sub: "" });
    expect((await discover(s)).items).toEqual([]);
  });

  test("cascade skipped (PUB_KEY_SECRET unset): the sub-keyed part runs, the cron later completes the kh-keyed part from the job row", async () => {
    const { khOfSecret } = await import("./public/routes");
    const khA = await khOfSecret("k")(A);
    const s = await setup({ ERASURE_PEPPER: PEPPER, PUBLIC_LIBRARY: "1" }); // no PUB_KEY_SECRET
    await s.login(A, s.clock.now - HOUR);
    listing(s, "pa", A);
    listing(s, "pb", B);
    s.db.exec(
      `INSERT INTO pub_reports (id, pid, ver, reporter_kh, category, weight, status, created_at) VALUES ('r1', 'pb', 1, '${khA}', 'spam', 5, 'open', 1)`,
    );
    s.db.exec(`INSERT INTO pub_usage (pid, kind, kh, day) VALUES ('pb', 'play', '${khA}', 1)`);
    await s.postEvent(await s.t.purge(A));
    await s.settle();
    expect(state(s, "pa")).toEqual({ state: "erased", publisher_sub: "" }); // sub-keyed: no secret needed
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_reports").get()).toEqual({ n: 1 }); // kh-keyed: skipped
    s.env.PUB_KEY_SECRET = "k"; // the public library is configured later
    await runCron(s.env, { waitUntil: () => undefined });
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_reports").get()).toEqual({ n: 0 });
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_usage").get()).toEqual({ n: 0 });
  });

  test("a purge job that predates the cascade (no Phase A, no job-time run) is healed by the cron from the job row, once per watermark", async () => {
    const s = await setup({ ERASURE_PEPPER: PEPPER, PUBLIC_LIBRARY: "1", PUB_KEY_SECRET: "k" });
    listing(s, "pa", A);
    listing(s, "pb", B);
    s.db.exec(
      `INSERT INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at) VALUES ('old', 'purge', '${A}', 'done', 'rooms', ${s.clock.now - 9000}, ${s.clock.now - 5000})`,
    );
    await runCron(s.env, { waitUntil: () => undefined });
    expect(state(s, "pa")).toBeNull(); // erased by the reconcile, then swept in the same run
    expect(state(s, "pb")).toMatchObject({ state: "live", publisher_sub: B });
    expect(s.db.query("SELECT v FROM state WHERE k = 'pub_purge_mark'").get()).toEqual({
      v: `${s.clock.now - 5000}:${A}`,
    });
  });
});

describe("D1-only storage lifecycle", () => {
  test("a missing bucket fails closed unless text-only is explicit", async () => {
    const s = await setup();
    const env = prod(s.env);
    delete env.BLOB;
    const { requireConfigured } = await import("./worker");
    for (const mode of ["0", "true", ""]) {
      env.TEXT_ONLY = mode;
      expect((await s.app.request(`${APP}/api/auth/session`, {}, env)).status).toBe(503);
      expect(() => requireConfigured(env)).toThrow();
      expect(() => jobDeps(env)).toThrow();
    }
  });

  test("purges text, waits for rooms and settles without a bucket", async () => {
    const s = await setup({ TEXT_ONLY: "1", TEXT_ONLY_RECEIPT: "x".repeat(43) });
    s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run("x".repeat(43));
    delete s.env.BLOB;
    const lib = buildLibrary(s.env);
    expect((await lib.put(A, uidOf(1), await gen(lib, A), await body(doc(), 0))).ok).toBe(true);
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
    await s.settle();
    expect(s.count("quizzes", A)).toBe(0);
    expect(s.job(A)).toEqual({ phase: "settle", cursor: "rooms" });
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("done");
  });

  test("an unmarked legacy orphan or a restored receipt cannot silently pass settlement", async () => {
    const s = await setup();
    s.blob.objects.set(`${await accountPrefix(A)}m/orphan.png`, PNG);
    delete s.env.BLOB;
    s.env.TEXT_ONLY = "1";
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
    await s.settle();
    expect(s.job(A)?.phase).toBe("r2");
    s.clock.now += SETTLE_MS;
    s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run("x".repeat(43));
    for (const receipt of ["", "y".repeat(43)]) {
      s.env.TEXT_ONLY_RECEIPT = receipt;
      s.db.exec("UPDATE lifecycle_jobs SET phase = 'settle', next_at = 0");
      await s.cron();
      expect(s.job(A)?.phase).toBe("settle");
      expect(await s.objects(A)).toBe(1);
    }
  });

  test("upload counters and historical pins block receiver and resumed purges even with matching receipts", async () => {
    for (const prior of [
      "uploads_today",
      "upload_bytes_today",
      "media_bytes",
      "media_count",
      "pin",
    ]) {
      const s = await setup({ TEXT_ONLY: "1", TEXT_ONLY_RECEIPT: "x".repeat(43) });
      delete s.env.BLOB;
      s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run("x".repeat(43));
      if (prior === "pin") {
        // No other evidence, even the account itself is absent.
        s.db.prepare("INSERT INTO room_pins VALUES ('prior', ?, 'x.png', 1)").run(A);
      } else {
        s.db
          .prepare(`INSERT INTO accounts (sub, gen, created_at, ${prior}) VALUES (?, 'test', 0, 1)`)
          .run(A);
      }
      // Unknown subjects normally have no job. A contradiction applies to the entire installation.
      expect((await s.postEvent(await s.t.purge(B))).status).toBe(202);
      await s.settle();
      expect(s.job(B)?.phase).toBe("r2");
      expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
      await s.settle();
      expect(s.job(A)?.phase).toBe("r2");
      const lib = buildLibrary(s.env);
      await lib.unpinMedia("prior");
      await lib.deletePins(A);
      s.clock.now += SETTLE_MS;
      for (const phase of ["d1", "settle"]) {
        s.db
          .prepare("UPDATE lifecycle_jobs SET phase = ?, next_at = 0 WHERE sub = ?")
          .run(phase, A);
        await s.cron();
        expect(s.job(A)?.phase).toBe(phase);
        expect(s.count(prior === "pin" ? "room_pins" : "accounts", A)).toBe(1);
      }
    }
  });

  test("another account deleting its last historical media revision cannot unblock purge", async () => {
    const s = await setup({ TEXT_ONLY: "1", TEXT_ONLY_RECEIPT: "x".repeat(43) });
    delete s.env.BLOB;
    s.db.prepare("INSERT INTO state VALUES ('text_only_receipt',?)").run("x".repeat(43));
    const lib = buildLibrary(s.env);
    const g = await gen(lib, B);
    expect((await lib.put(B, uidOf(1), g, await body(doc(), 0))).ok).toBe(true);
    s.db.exec(`UPDATE revisions SET refs='["prior.png"]'`);
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
    await s.settle();
    expect(s.job(A)?.phase).toBe("r2");
    expect((await lib.remove(B, uidOf(1), 1, g)).ok).toBe(true);
    expect(s.count("revisions", B)).toBe(0);
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("r2");
  });

  test("private refs and public media balances survive Phase A as evidence, including resumed jobs", async () => {
    for (const sql of [
      `INSERT INTO revisions VALUES (?, 'q', 1, 'hash', '{}', '["pic.png"]', 1, 0)`,
      "INSERT INTO pub_publishers (sub,created_at,media_bytes) VALUES (?,0,1)",
      "INSERT INTO state VALUES ('pub_media_bytes','1')",
    ]) {
      const s = await setup({ TEXT_ONLY: "1", TEXT_ONLY_RECEIPT: "x".repeat(43) });
      delete s.env.BLOB;
      s.db.prepare("INSERT INTO state VALUES ('text_only_receipt', ?)").run("x".repeat(43));
      s.db.prepare(sql).run(...(sql.includes("?") ? [A] : []));
      expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
      await s.settle();
      expect(s.job(A)?.phase).toBe("r2");
      s.clock.now += SETTLE_MS;
      s.db.exec("UPDATE lifecycle_jobs SET phase = 'settle', next_at = 0");
      await s.cron();
      expect(s.job(A)?.phase).toBe("settle");
    }
  });

  test("media, public media refs or an orphaned write keep even resumed jobs pending", async () => {
    for (const prior of ["media", "public", "orphan", "bound"]) {
      const s = await setup();
      if (prior === "media") {
        await s.seed(A);
        s.db.exec("DELETE FROM state");
      }
      if (prior === "public")
        s.db.exec(
          "INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at) VALUES ('p1', 1, 1, 'h', '{}', '[\"x.png\"]', 1, 'ready', 1)",
        );
      if (prior === "orphan") {
        const { r2Blob } = await import("./blob");
        await r2Blob(s.env).put("pub-ledger/test", PNG, await hexOf(PNG));
      }
      s.env.TEXT_ONLY = "1";
      s.env.TEXT_ONLY_RECEIPT = "x".repeat(43);
      s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run("x".repeat(43));
      if (prior !== "bound") delete s.env.BLOB;
      expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
      await s.settle();
      expect(s.job(A)?.phase).toBe("r2");
      s.clock.now += SETTLE_MS;
      for (const phase of ["d1", "settle"]) {
        s.db.prepare("UPDATE lifecycle_jobs SET phase = ?, next_at = 0").run(phase);
        await s.cron();
        expect(s.job(A)?.phase).toBe(phase);
      }
      if (prior === "media") expect(s.count("media", A)).toBe(1);
    }
  });

  test("public text history does not contradict text-only: receiver purge completes without R2", async () => {
    const receipt = "x".repeat(43);
    const s = await setup({
      PUBLIC_LIBRARY: "1",
      PUB_KEY_SECRET: "k",
      TEXT_ONLY: "1",
      TEXT_ONLY_RECEIPT: receipt,
    });
    delete s.env.BLOB;
    s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run(receipt);
    listing(s, "pa", A);
    s.db.exec(`INSERT INTO pub_publishers (sub, created_at) VALUES ('${A}', 1);
      INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at)
        VALUES ('pa', 1, 1, 'h', '{}', '[]', 2, 'ready', 1);
      INSERT INTO pub_mod_log (id, pid, action, reason, actor_kh, at)
        VALUES ('m1', 'pa', 'auto_review', 'reports_threshold', 'kh', 1)`);
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
    await s.settle();
    expect(state(s, "pa")).toEqual({ state: "erased", publisher_sub: "" });
    expect(s.job(A)).toEqual({ phase: "settle", cursor: "rooms" });
    s.clock.now += SETTLE_MS;
    await s.cron();
    expect(s.job(A)?.phase).toBe("done");
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_publishers WHERE sub = ?").get(A)).toEqual({
      n: 0,
    });
  });

  test("a public media marker contradicts text-only even when version refs are empty", async () => {
    const receipt = "x".repeat(43);
    const s = await setup({
      PUBLIC_LIBRARY: "1",
      PUB_KEY_SECRET: "k",
      TEXT_ONLY: "1",
      TEXT_ONLY_RECEIPT: receipt,
    });
    delete s.env.BLOB;
    s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run(receipt);
    listing(s, "pm", A);
    s.db.exec("UPDATE pub_listings SET has_media = 1 WHERE pid = 'pm'");
    s.db.exec(
      "INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at) VALUES ('pm', 1, 1, 'h', '{}', '[]', 2, 'ready', 1)",
    );
    expect((await s.postEvent(await s.t.purge(A))).status).toBe(202);
    await s.settle();
    expect(s.job(A)?.phase).toBe("r2");
    s.clock.now += SETTLE_MS;
    s.db.exec("UPDATE lifecycle_jobs SET phase = 'settle', next_at = 0");
    await s.cron();
    expect(s.job(A)?.phase).toBe("settle");
  });

  test("text-only scheduled cron still reconciles a purge job and sweeps public text rows", async () => {
    const receipt = "x".repeat(43);
    const s = await setup({
      PUBLIC_LIBRARY: "1",
      PUB_KEY_SECRET: "k",
      TEXT_ONLY: "1",
      TEXT_ONLY_RECEIPT: receipt,
    });
    delete s.env.BLOB;
    s.db.prepare("INSERT INTO state (k, v) VALUES ('text_only_receipt', ?)").run(receipt);
    listing(s, "pa", A);
    s.db.exec(
      "INSERT INTO pub_versions (pid, ver, src_rev, content_hash, doc, refs, bytes, state, created_at) VALUES ('pa', 1, 1, 'h', '{}', '[]', 2, 'ready', 1)",
    );
    s.db.exec(
      `INSERT INTO lifecycle_jobs (id, kind, sub, phase, cursor, created_at, updated_at)
       VALUES ('old', 'purge', '${A}', 'done', 'rooms', ${s.clock.now - 9000}, ${s.clock.now - 5000})`,
    );
    await runCron(s.env, { waitUntil: () => undefined });
    expect(s.db.query("SELECT * FROM pub_listings WHERE pid = 'pa'").get()).toBeNull();
    expect(s.db.query("SELECT COUNT(*) AS n FROM pub_versions").get()).toEqual({ n: 0 });
    expect(s.db.query("SELECT v FROM state WHERE k = 'pub_purge_mark'").get()).toEqual({
      v: `${s.clock.now - 5000}:${A}`,
    });
  });
});
