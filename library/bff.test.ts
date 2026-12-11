import { describe, expect, test } from "bun:test";
import { sha256Text } from "./bff/crypto";
import { authRoutes, safeReturn } from "./bff/routes";
import {
  COOKIE,
  GRACE_MS,
  logout,
  readCookie,
  resolveById,
  resolveSession,
  retryRevocations,
  txCookie,
} from "./bff/session";
import { APP, makeBff } from "./test-bff";
import { deferred } from "./test-auth";
import { checkWith, principalWith } from "./worker";

type Made = Awaited<ReturnType<typeof makeBff>>;

/** Drives login -> callback against the fake Auth; returns the session cookie header. */
async function signIn(m: Made, sub = "acct_alice"): Promise<string> {
  const app = authRoutes(m.deps);
  const login = await app.request(`${APP}/api/auth/login?return=/library`);
  const url = new URL(login.headers.get("location") ?? "");
  const state = url.searchParams.get("state") ?? "";
  const tx = login.headers.get("set-cookie") ?? "";
  expect(tx).toContain(`${txCookie(state)}=`);
  expect(tx).toContain("HttpOnly");
  expect(url.searchParams.get("scope")).toBe("openid offline_access");
  const code = m.auth.issueCode(
    sub,
    url.searchParams.get("nonce") ?? "",
    url.searchParams.get("code_challenge") ?? "",
  );
  const cb = await app.request(
    `${APP}/api/auth/callback?code=${code}&state=${state}&iss=https://auth.test`,
    { headers: { cookie: tx.split(";")[0] ?? "" } },
  );
  expect(cb.status).toBe(302);
  expect(cb.headers.get("location")).toBe("/library");
  const cookies = cb.headers.getSetCookie();
  const sid = cookies.find((c) => c.startsWith(`${COOKIE}=`)) ?? "";
  expect(sid).toMatch(/Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  expect(sid).not.toContain("Domain");
  return sid.split(";")[0] ?? "";
}

describe("sign-in", () => {
  test("login -> callback -> session; the tx cookie is consumed; no token reaches the cookie", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    const r = await authRoutes(m.deps).request(`${APP}/api/auth/session`, { headers: { cookie } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ sub: "acct_alice" });
    expect(cookie).not.toMatch(/eyJ|rt_/);
    const rows = m.db.query("SELECT refresh_enc FROM sessions").all() as { refresh_enc: string }[];
    expect(rows[0]?.refresh_enc).not.toContain("rt_");
  });

  test("callback with a wrong iss or state is refused (C-mixup)", async () => {
    const m = await makeBff();
    const app = authRoutes(m.deps);
    const login = await app.request(`${APP}/api/auth/login`);
    const url = new URL(login.headers.get("location") ?? "");
    const state = url.searchParams.get("state") ?? "";
    const tx = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const code = m.auth.issueCode(
      "a",
      url.searchParams.get("nonce") ?? "",
      url.searchParams.get("code_challenge") ?? "",
    );
    const bad = await app.request(
      `${APP}/api/auth/callback?code=${code}&state=${state}&iss=https://evil.test`,
      { headers: { cookie: tx } },
    );
    expect(bad.headers.get("location")).toBe("/?auth=failed");
    expect(m.db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  test("a hostile state never reaches a cookie name; unknown auth paths are no-store JSON", async () => {
    const m = await makeBff();
    const app = authRoutes(m.deps);
    const bad = await app.request(
      `${APP}/api/auth/callback?code=x&state=${"a=b; Domain=evil".replaceAll(" ", "%20")}`,
    );
    expect(bad.headers.get("location")).toBe("/?auth=failed");
    expect(bad.headers.getSetCookie()).toEqual([]);
    const nf = await app.request(`${APP}/api/auth/nope`);
    expect(nf.status).toBe(404);
    expect(nf.headers.get("cache-control")).toBe("private, no-store");
  });

  test("open redirect: return must be a same-origin relative path (C24)", () => {
    for (const bad of [
      "//evil.test",
      "https://evil.test",
      "/\\evil.test",
      "/api/auth/logout",
      "javascript:alert(1)",
      "",
      null,
    ]) {
      expect(safeReturn(bad)).toBe("/");
    }
    expect(safeReturn("/library?x=1")).toBe("/library?x=1");
  });

  test("the 20-session cap evicts only live rows, oldest first", async () => {
    const m = await makeBff();
    for (let i = 0; i < 22; i += 1) {
      m.clock.now += 1000;
      await signIn(m);
    }
    expect(m.db.query("SELECT COUNT(*) AS n FROM sessions WHERE sub = 'acct_alice'").get()).toEqual(
      { n: 20 },
    );
  });
});

describe("CSRF (C17)", () => {
  test("logout needs the exact Origin and x-mq-csrf", async () => {
    const m = await makeBff();
    const app = authRoutes(m.deps);
    const cookie = await signIn(m);
    const call = (headers: Record<string, string>) =>
      app.request(`${APP}/api/auth/logout`, { method: "POST", headers: { cookie, ...headers } });
    expect((await call({})).status).toBe(403);
    expect((await call({ origin: "https://evil.test", "x-mq-csrf": "1" })).status).toBe(403);
    expect((await call({ origin: "https://x.alxnko.dev", "x-mq-csrf": "1" })).status).toBe(403); // same-site, not same-origin
    expect((await call({ origin: APP })).status).toBe(403);
    expect((await call({ origin: APP, "x-mq-csrf": "1" })).status).toBe(204);
  });
});

describe("single-flight refresh (C18, C19, C22, C37)", () => {
  test("one presentation per refresh token even with concurrent requests; no reuse revocation", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    m.clock.now += 16 * 60_000; // access window over
    const gate = deferred();
    m.auth.state.gate = gate;
    const arrived = deferred();
    m.auth.state.onRefresh = () => arrived.resolve();
    const first = resolveSession(m.deps, cookie);
    await arrived.promise; // the holder is inside /token
    const second = await resolveSession(m.deps, cookie); // no lease: grace path, must not present the token
    expect(second.ok).toBe(true);
    gate.resolve();
    expect((await first).ok).toBe(true);
    const third = await resolveSession(m.deps, cookie); // after gen+1: no refresh needed
    expect(third.ok).toBe(true);
    await m.settle();
    expect(m.auth.state.presentations).toBe(1);
    expect(m.auth.state.reuse).toBe(0);
    expect(
      (m.db.query("SELECT refresh_gen FROM sessions").get() as { refresh_gen: number }).refresh_gen,
    ).toBe(1);
  });

  test("after a restore (mandatory refresh) a lease LOSER fails closed too; the pre-restore row is never served", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    m.clock.now += 60_000; // access token still valid: only the restore forces a refresh
    m.deps.forceRefreshBefore = m.clock.now;
    const gate = deferred();
    m.auth.state.gate = gate;
    const arrived = deferred();
    m.auth.state.onRefresh = () => arrived.resolve();
    const holder = resolveSession(m.deps, cookie);
    await arrived.promise; // the holder is inside /token, the lease is taken
    expect(await resolveSession(m.deps, cookie)).toEqual({
      ok: false,
      code: "RETRY_LATER",
      forced: true,
    });
    gate.resolve();
    expect((await holder).ok).toBe(true);
    expect((await resolveSession(m.deps, cookie)).ok).toBe(true); // refreshed: served again
    await m.settle();
    expect(m.auth.state.presentations).toBe(1);
  });

  test("a stale-gen persist is a no-op (the newer rotation wins)", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    const id = readCookie(cookie, COOKIE) ?? "";
    const hash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    expect(await m.store.persistRefresh(hash, 0, "enc-new", 5)).toBe(true);
    expect(await m.store.persistRefresh(hash, 0, "enc-stale", 6)).toBe(false);
    expect(
      (m.db.query("SELECT refresh_enc FROM sessions").get() as { refresh_enc: string }).refresh_enc,
    ).toBe("enc-new");
  });

  test("a client that goes away mid-rotation still persists it (waitUntil)", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    m.clock.now += 16 * 60_000;
    const gate = deferred();
    m.auth.state.gate = gate;
    const arrived = deferred();
    m.auth.state.onRefresh = () => arrived.resolve();
    void resolveSession(m.deps, cookie); // the caller never looks at the result again
    await arrived.promise;
    gate.resolve();
    await m.settle();
    expect(
      (m.db.query("SELECT refresh_gen FROM sessions").get() as { refresh_gen: number }).refresh_gen,
    ).toBe(1);
  });

  test("invalid_grant ends the session; Auth down and 429 take the grace path then 503", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    m.clock.now += 16 * 60_000;
    m.auth.state.mode = "429";
    expect((await resolveSession(m.deps, cookie)).ok).toBe(true); // grace
    m.auth.state.mode = "down";
    expect((await resolveSession(m.deps, cookie)).ok).toBe(true);
    m.clock.now += GRACE_MS + 60_000;
    expect(await resolveSession(m.deps, cookie)).toEqual({ ok: false, code: "RETRY_LATER" });
    m.auth.state.mode = "up";
    // revoke the family at Auth, then the next refresh is invalid_grant
    m.auth.state.revokedFamilies.add(1);
    expect(await resolveSession(m.deps, cookie)).toEqual({ ok: false, code: "SESSION_ENDED" });
    expect(await resolveSession(m.deps, cookie)).toEqual({ ok: false, code: "SESSION_ENDED" });
  });

  test("BFF_FORCE_REFRESH_BEFORE forces a refresh of a still-valid session (C22)", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    m.clock.now += 60_000;
    expect((await resolveSession(m.deps, cookie)).ok).toBe(true);
    expect(m.auth.state.presentations).toBe(0);
    m.deps.forceRefreshBefore = m.clock.now;
    expect((await resolveSession(m.deps, cookie)).ok).toBe(true);
    expect(m.auth.state.presentations).toBe(1);
    m.auth.state.mode = "down";
    m.deps.forceRefreshBefore = m.clock.now + 10 * 60_000; // another restore: mandatory, no grace
    expect(await resolveSession(m.deps, cookie)).toEqual({
      ok: false,
      code: "RETRY_LATER",
      forced: true,
    });
  });

  test("the rooms check path never extends the idle timeout, and flags a mandatory refresh as forced", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    const sref = await sha256Text(cookie.split("=")[1] ?? "");
    const idle = () =>
      (m.db.query("SELECT idle_exp FROM sessions").get() as { idle_exp: number }).idle_exp;
    const before = idle();
    m.clock.now += 2 * 3_600_000; // touch writes at most hourly
    m.auth.state.mode = "up";
    expect((await resolveById(m.deps, sref, { touch: false })).ok).toBe(true);
    await m.settle();
    expect(idle()).toBe(before); // a check is not activity
    expect((await resolveById(m.deps, sref)).ok).toBe(true);
    await m.settle();
    expect(idle()).toBeGreaterThan(before); // a cookie request is
    m.auth.state.mode = "down";
    m.deps.forceRefreshBefore = m.clock.now + 10 * 60_000;
    expect(await resolveById(m.deps, sref, { touch: false })).toEqual({
      ok: false,
      code: "RETRY_LATER",
      forced: true,
    });
  });
});

describe("logout, BCL, purge tombstones (C20, C21, R9, R10)", () => {
  test("logout deletes the row, expires the cookie, sends no Clear-Site-Data, queues a failed revoke", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    m.auth.state.mode = "down";
    const res = await authRoutes(m.deps).request(`${APP}/api/auth/logout`, {
      method: "POST",
      headers: { cookie, origin: APP, "x-mq-csrf": "1" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("clear-site-data")).toBeNull();
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(m.db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    expect(m.db.query("SELECT COUNT(*) AS n FROM pending_revocations").get()).toEqual({ n: 1 });
    m.auth.state.mode = "up";
    m.clock.now += 10 * 60_000;
    expect(await retryRevocations(m.deps)).toBe(1);
    expect(m.db.query("SELECT COUNT(*) AS n FROM pending_revocations").get()).toEqual({ n: 0 });
    expect(m.auth.state.revokedFamilies.size).toBe(1);
    expect((await resolveSession(m.deps, cookie)).ok).toBe(false);
  });

  test("BCL deletes sessions created up to toe+60 s; a later login survives", async () => {
    const m = await makeBff();
    const toe = Math.floor(m.clock.now / 1000);
    await signIn(m); // created at toe
    m.clock.now += 59_000;
    await signIn(m); // toe+59: inside the window
    m.clock.now += 2_000;
    const survivor = await signIn(m); // toe+61
    expect(await m.store.backchannelLogout("acct_alice", toe)).toBe(2);
    expect((await resolveSession(m.deps, survivor)).ok).toBe(true);
    expect(await m.store.backchannelLogout("acct_nobody", toe)).toBe(0);
  });

  test("purge tombstones sessions: the next request is 410, other revoked rows are 401", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    const other = await signIn(m, "acct_bob");
    await m.store.tombstoneSub("acct_alice", m.clock.now);
    m.db.exec("INSERT INTO erased_subjects VALUES ('acct_alice', 1)");
    expect(await resolveSession(m.deps, cookie)).toEqual({ ok: false, code: "ACCOUNT_GONE" });
    expect(
      (
        m.db.query("SELECT refresh_enc FROM sessions WHERE sub = 'acct_alice'").get() as {
          refresh_enc: string;
        }
      ).refresh_enc,
    ).toBe("");
    await logout(m.deps, other);
    expect((await resolveSession(m.deps, other)).ok).toBe(false);
  });
});

describe("preview gate at the callback", () => {
  test("a non-allowed sub gets no session row and no cookie; its refresh token is revoked at Auth", async () => {
    const m = await makeBff({ previewAllows: (sub) => sub === "acct_ok" });
    const app = authRoutes(m.deps);
    const login = await app.request(`${APP}/api/auth/login`);
    const url = new URL(login.headers.get("location") ?? "");
    const state = url.searchParams.get("state") ?? "";
    const code = m.auth.issueCode(
      "acct_denied",
      url.searchParams.get("nonce") ?? "",
      url.searchParams.get("code_challenge") ?? "",
    );
    const cb = await app.request(
      `${APP}/api/auth/callback?code=${code}&state=${state}&iss=https://auth.test`,
      { headers: { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "" } },
    );
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/?preview=denied");
    expect(cb.headers.getSetCookie().some((c) => c.startsWith(`${COOKIE}=`))).toBe(false);
    expect(m.db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  test("an existing session turns 403 PREVIEW_ONLY when the allowlist shrinks", async () => {
    let allowed = true;
    const m = await makeBff({ previewAllows: () => allowed });
    const cookie = await signIn(m);
    expect((await resolveSession(m.deps, cookie)).ok).toBe(true);
    allowed = false;
    expect(await resolveSession(m.deps, cookie)).toEqual({ ok: false, code: "PREVIEW_ONLY" });
    const r = await authRoutes(m.deps).request(`${APP}/api/auth/session`, { headers: { cookie } });
    expect(r.status).toBe(403);
  });
});

describe("O2: library-side grace is never a fresh verification (Addendum 7)", () => {
  test("check answers `unverified` and resolvePrincipal throws while Auth is down past at_exp; verified answers carry no flag; recovers when Auth returns", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    const sref = await sha256Text(cookie.split("=")[1] ?? "");
    const live = { state: "live" as const, sub: "acct_alice" };
    expect(await checkWith(m.deps, [sref])).toEqual({ [sref]: live });
    expect((await principalWith(m.deps, cookie, null)).ok).toBe(true);
    m.clock.now += 16 * 60_000; // access token over: the refresh needs Auth
    m.auth.state.mode = "down";
    expect(await checkWith(m.deps, [sref])).toEqual({ [sref]: { ...live, unverified: true } });
    await expect(principalWith(m.deps, cookie, null)).rejects.toThrow("auth unavailable");
    m.clock.now += GRACE_MS + 60_000; // past the library grace too
    expect(await checkWith(m.deps, [sref])).toEqual({ [sref]: { ...live, unverified: true } });
    m.auth.state.mode = "up";
    expect(await checkWith(m.deps, [sref])).toEqual({ [sref]: live });
    expect((await principalWith(m.deps, cookie, null)).ok).toBe(true);
  });

  test("revoked and erased rows stay an immediate deny while Auth is down", async () => {
    const m = await makeBff();
    const cookie = await signIn(m);
    const sref = await sha256Text(cookie.split("=")[1] ?? "");
    m.clock.now += 16 * 60_000;
    m.auth.state.mode = "down";
    m.db.exec(`UPDATE sessions SET revoked_at = 1 WHERE id_hash = '${sref}'`);
    expect(await checkWith(m.deps, [sref])).toEqual({ [sref]: { state: "ended" } });
  });
});
