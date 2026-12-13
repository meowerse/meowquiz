import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MemoryStorage } from "../../services/memory";
import {
  bootSession,
  activateSpace,
  finishSignOut,
  readDevice,
  setPendingLogout,
  settlePendingLogout,
} from "../../services/library-spaces";
import { fetchSession, postLogout } from "../../services/library-api";
import { accountRoot, scoped } from "../../services/scoped-storage";

const store = new Map<string, string>();
const assigned: string[] = [];
let search = "";
let respond: (init?: RequestInit) => Promise<Response> = async () =>
  new Response("{}", { status: 401 });

let originalFetch: typeof fetch;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  store.clear();
  assigned.length = 0;
  search = "";
  Object.assign(globalThis, {
    location: {
      assign: (url: string) => assigned.push(url),
      pathname: "/remote",
      get search() {
        return search;
      },
    },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    history: { replaceState: () => undefined },
    fetch: (_input: unknown, init?: RequestInit) => respond(init),
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "location");
  Reflect.deleteProperty(globalThis, "sessionStorage");
  Reflect.deleteProperty(globalThis, "history");
});

const mod = () => import("./session");

const engineFake = () => {
  const calls: string[] = [];
  return { calls, stop: async () => void calls.push("stop") };
};

describe("BFF session client", () => {
  test("login redirects to the library with a relative return path; fresh adds fresh=1", async () => {
    const { login } = await mod();
    const root = new MemoryStorage();
    await login(root, "/remote");
    await login(root, "/remote", true);
    expect(assigned).toEqual([
      "/api/auth/login?return=%2Fremote",
      "/api/auth/login?return=%2Fremote&fresh=1",
    ]);
  });

  test("a signed-out, gated or offline server is no session; a 200 body is", async () => {
    const { loadSession, signOut, currentAuth } = await mod();
    const root = new MemoryStorage();
    for (const status of [401, 403, 410, 503]) {
      respond = async () => new Response("{}", { status });
      expect(await loadSession(root)).toBeNull();
    }
    respond = () => Promise.reject(new Error("offline"));
    expect(await loadSession(root)).toBeNull();
    respond = async () => Response.json({ sub: "acct_a", preview: true });
    const found = await loadSession(root);
    expect(found?.sub).toBe("acct_a");
    expect(found?.headers(true)).toEqual({}); // a cookie session adds no Authorization header
    respond = async () => new Response(null, { status: 204 });
    await signOut(root);
    expect(currentAuth()).toBeNull();
  });

  test("sign-out closes room sockets, locks the active space and ends the server session", async () => {
    const { signOut, onSignOut } = await mod();
    const root = new MemoryStorage();
    await activateSpace(root, "k1");
    let closed = 0;
    onSignOut(() => (closed += 1));
    const calls: string[] = [];
    respond = async () => (calls.push("logout"), new Response(null, { status: 204 }));
    await signOut(root);
    expect(calls).toEqual(["logout"]);
    expect(closed).toBe(1);
    expect(await readDevice(root)).toEqual({ active: null, locked: ["k1"] }); // no pendingLogout
  });

  test("offline sign-out queues the logout; a reload stays signed out while it is pending, and finishes it once online", async () => {
    const { signOut, loadSession } = await mod();
    const root = new MemoryStorage();
    await activateSpace(root, "k1");
    respond = () => Promise.reject(new Error("offline"));
    await signOut(root);
    expect(await readDevice(root)).toEqual({ active: null, locked: ["k1"], pendingLogout: true });
    // the logout POST still fails while GET /session says "live": the live cookie must not unlock anything
    respond = async (init) =>
      init?.method === "POST"
        ? new Response(null, { status: 503 })
        : Response.json({ sub: "acct_a" });
    expect(await loadSession(root)).toBeNull();
    expect((await readDevice(root)).pendingLogout).toBe(true);
    // back online: the queued logout is sent first, then the session reads as signed out
    respond = async () => new Response(null, { status: 204 });
    expect(await loadSession(root)).toBeNull();
    expect((await readDevice(root)).pendingLogout).toBeUndefined();
  });

  describe("under the library shell the Online panel signs out through the shell's path on the ROOT storage", () => {
    // The shell hands the host a SCOPED storage while an account space is shown; the sign-out must
    // still read and write the device state on the ROOT, or it locks nothing and loses its queue.
    test("online: space locked on the root, engine stopped, reload is signed out", async () => {
      const root = new MemoryStorage();
      await activateSpace(root, "k1");
      const hostStorage = scoped(root, accountRoot("k1")); // what useServices() returns
      expect(await readDevice(hostStorage)).toEqual({ active: null, locked: [] }); // the wrong path sees nothing
      const engine = engineFake();
      respond = async () => new Response(null, { status: 204 });
      await finishSignOut(root, engine, "k1", "lock");
      expect(engine.calls).toEqual(["stop"]);
      expect(await readDevice(root)).toEqual({ active: null, locked: ["k1"] });
      respond = async () => new Response("{}", { status: 401 });
      const boot = await bootSession(root, postLogout, fetchSession);
      expect(boot.session).toEqual({ state: "out" });
      expect(boot.dev.locked).toEqual(["k1"]);
    });

    test("offline: the logout is queued on the root and finished on boot; the live cookie unlocks nothing meanwhile", async () => {
      const root = new MemoryStorage();
      await activateSpace(root, "k1");
      respond = () => Promise.reject(new Error("offline"));
      await finishSignOut(root, engineFake(), "k1", "lock");
      expect((await readDevice(root)).pendingLogout).toBe(true);
      respond = async (init) =>
        init?.method === "POST" ? new Response(null, { status: 503 }) : Response.json({ sub: "a" });
      expect((await bootSession(root, postLogout, fetchSession)).session).toEqual({ state: "out" });
      respond = async () => new Response(null, { status: 204 });
      const boot = await bootSession(root, postLogout, fetchSession);
      expect(boot.dev.pendingLogout).toBeUndefined();
    });

    test("the pending marker and the lock are durable BEFORE the logout request leaves; only a confirmed logout clears it", async () => {
      const root = new MemoryStorage();
      await activateSpace(root, "k1");
      const seen: unknown[] = [];
      respond = async () => {
        seen.push(await readDevice(root));
        return new Response(null, { status: 503 });
      };
      await finishSignOut(root, engineFake(), "k1", "lock");
      expect(seen).toEqual([{ active: null, locked: ["k1"], pendingLogout: true }]);
      expect((await readDevice(root)).pendingLogout).toBe(true); // 503 is not confirmation
      respond = async () => new Response("{}", { status: 401 }); // no session left: goal reached
      expect(await settlePendingLogout(root)).toBe(true);
      expect((await readDevice(root)).pendingLogout).toBeUndefined();
    });

    test("sign-in is refused while a logout cannot be confirmed, and an in-flight session answer loses to a later marker", async () => {
      const root = new MemoryStorage();
      await setPendingLogout(root, true);
      respond = () => Promise.reject(new Error("offline"));
      expect(await settlePendingLogout(root)).toBe(false);
      await setPendingLogout(root, false);
      const boot = await bootSession(root, postLogout, async () => {
        await setPendingLogout(root, true); // a sign-out lands while the session request is in flight
        return { state: "in" };
      });
      expect(boot.session).toEqual({ state: "out" });
    });

    test("viewing the device space (nothing active): the engine is still stopped and the account is still locked", async () => {
      const root = new MemoryStorage();
      const engine = engineFake();
      respond = async () => new Response(null, { status: 204 });
      await finishSignOut(root, engine, "k1", "lock");
      expect(engine.calls).toEqual(["stop"]);
      expect((await readDevice(root)).locked).toEqual(["k1"]);
    });
  });

  test("a loadSession that was in flight cannot repopulate the session a sign-out cleared", async () => {
    const { loadSession, forgetSession, currentAuth } = await mod();
    const gate = Promise.withResolvers<void>();
    respond = async (init) => {
      if (init?.method !== "POST") await gate.promise;
      return Response.json({ sub: "acct_a" });
    };
    const pending = loadSession(new MemoryStorage());
    forgetSession();
    gate.resolve();
    expect(await pending).toBeNull();
    expect(currentAuth()).toBeNull();
  });

  test("the sign-in intent survives the redirect once; a denied or failed return is `failed`", async () => {
    const { beginSignIn, isSignInReturn, completeSignIn } = await mod();
    expect(isSignInReturn()).toBe(false);
    await beginSignIn(new MemoryStorage(), { after: "recover", roomId: "r1" }, true);
    expect(isSignInReturn()).toBe(true);
    expect(assigned[0]).toContain("fresh=1");
    search = "?preview=denied";
    expect(await completeSignIn(new MemoryStorage())).toBe("denied");
    expect(isSignInReturn()).toBe(false); // consumed: a reload never replays it
    await beginSignIn(new MemoryStorage(), { after: "connect" });
    search = "";
    respond = async () => Response.json({ sub: "acct_a" });
    expect(await completeSignIn(new MemoryStorage())).toEqual({ after: "connect" });
  });
});
