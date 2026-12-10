import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const store = new Map<string, string>();
const assigned: string[] = [];
let search = "";
let respond: () => Promise<Response> = async () => new Response("{}", { status: 401 });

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
    fetch: () => respond(),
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
    for (const status of [401, 403, 410, 503]) {
      respond = async () => new Response("{}", { status });
      expect(await loadSession()).toBeNull();
    }
    respond = () => Promise.reject(new Error("offline"));
    expect(await loadSession()).toBeNull();
    respond = async () => Response.json({ sub: "acct_a", preview: true });
    const found = await loadSession();
    expect(found?.sub).toBe("acct_a");
    expect(found?.headers(true)).toEqual({}); // a cookie session adds no Authorization header
    respond = async () => new Response(null, { status: 204 });
    signOut();
    expect(currentAuth()).toBeNull();
  });

  test("the sign-in intent survives the redirect once; a denied or failed return is `failed`", async () => {
    const { beginSignIn, isSignInReturn, completeSignIn } = await mod();
    expect(isSignInReturn()).toBe(false);
    beginSignIn({ after: "recover", roomId: "r1" }, true);
    expect(isSignInReturn()).toBe(true);
    expect(assigned[0]).toContain("fresh=1");
    search = "?preview=denied";
    expect(await completeSignIn()).toBe("failed");
    expect(isSignInReturn()).toBe(false); // consumed: a reload never replays it
    beginSignIn({ after: "connect" });
    search = "";
    respond = async () => Response.json({ sub: "acct_a" });
    expect(await completeSignIn()).toEqual({ after: "connect" });
  });
});
