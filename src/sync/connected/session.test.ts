import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MemoryStorage } from "../../services/memory";
import { activateSpace, readDevice } from "../../services/library-spaces";

const store = new Map<string, string>();
const assigned: string[] = [];
let search = "";
let respond: (init?: RequestInit) => Promise<Response> = async () =>
  new Response("{}", { status: 401 });

beforeEach(() => {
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
  Reflect.deleteProperty(globalThis, "location");
  Reflect.deleteProperty(globalThis, "sessionStorage");
  Reflect.deleteProperty(globalThis, "history");
});

const mod = () => import("./session");

describe("BFF session client", () => {
  test("login redirects to the library with a relative return path; fresh adds fresh=1", async () => {
    const { login } = await mod();
    login("/remote");
    login("/remote", true);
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

  test("the sign-in intent survives the redirect once; a denied or failed return is `failed`", async () => {
    const { beginSignIn, isSignInReturn, completeSignIn } = await mod();
    expect(isSignInReturn()).toBe(false);
    beginSignIn({ after: "recover", roomId: "r1" }, true);
    expect(isSignInReturn()).toBe(true);
    expect(assigned[0]).toContain("fresh=1");
    search = "?preview=denied";
    expect(await completeSignIn(new MemoryStorage())).toBe("failed");
    expect(isSignInReturn()).toBe(false); // consumed: a reload never replays it
    beginSignIn({ after: "connect" });
    search = "";
    respond = async () => Response.json({ sub: "acct_a" });
    expect(await completeSignIn(new MemoryStorage())).toEqual({ after: "connect" });
  });
});
