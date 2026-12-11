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
  const sessions = new SessionStore(d1);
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
    for (let run = 0; run < 2; run += 1) await s.cron();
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
