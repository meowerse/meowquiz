import { describe, expect, test } from "bun:test";
import { createNavigator, type HistoryEnv, type Layer } from "./navigation";
import { parsePath, pathOf, quizRef } from "./routes";

/** A browser history: entries, an index, and asynchronous `go()` like the real thing. */
function fakeHistory(startUrl = "/", startState: unknown = null, options: { deaf?: boolean } = {}) {
  const entries: { state: unknown; url: string }[] = [{ state: startState, url: startUrl }];
  let at = 0;
  let listener: (() => void) | null = null;
  const env: HistoryEnv = {
    state: () => entries[at]?.state ?? null,
    url: () => entries[at]?.url ?? "/",
    pathname: () => (entries[at]?.url ?? "/").split(/[?#]/)[0] ?? "/",
    push(state, url) {
      entries.splice(at + 1);
      entries.push({ state, url });
      at += 1;
    },
    replace(state, url) {
      entries[at] = { state, url };
    },
    watchdogMs: 30,
    go(delta) {
      if (options.deaf) return; // a go() the browser swallows: no popstate ever
      const target = Math.max(0, Math.min(entries.length - 1, at + delta));
      // A microtask models the asynchronous traversal without depending on timer scheduling:
      // a chained re-traversal must still land before `settle()` (a 5 ms macrotask) on a busy
      // CI runner.
      queueMicrotask(() => {
        at = target;
        listener?.();
      });
    },
    onPop(next) {
      listener = next;
      return () => (listener = null);
    },
  };
  return {
    env,
    urls: () => entries.map((entry) => entry.url),
    get at() {
      return at;
    },
    /** The user's Back / Forward button. */
    user: (delta: number) => env.go(delta),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

function layer(options: { locked?: () => boolean } = {}) {
  const log = { closed: 0, refused: 0 };
  const value: Layer = {
    close: () => (log.closed += 1),
    locked: options.locked ?? (() => false),
    refused: () => (log.refused += 1),
  };
  return { value, log };
}

function start(url = "/", state: unknown = null) {
  const history = fakeHistory(url, state);
  const nav = createNavigator(history.env);
  nav.start();
  return { history, nav };
}

describe("routes", () => {
  test("Arena host restores after Back/Forward and guest links keep the invitation", async () => {
    const { nav, history } = start();
    nav.push({ name: "arena", ref: "host" });
    expect(history.urls()).toEqual(["/", "/arena?host=1"]);
    history.user(-1);
    await settle();
    expect(nav.route()).toEqual({ name: "home" });
    history.user(1);
    await settle();
    expect(nav.route()).toEqual({ name: "arena", ref: "host" });
    const guest = start("/arena?code=12345678");
    expect(guest.nav.route()).toEqual({ name: "arena" });
    expect(guest.history.urls()).toEqual(["/arena?code=12345678"]);
  });
  test("parse and print every route; unknown and API paths are not routes", () => {
    for (const path of [
      "/",
      "/library",
      "/discover",
      "/arena",
      "/editor/abc",
      "/setup",
      "/play",
      "/remote",
    ]) {
      const route = parsePath(path);
      expect(route).not.toBeNull();
      expect(pathOf(route ?? { name: "home" })).toBe(path);
    }
    for (const path of [
      "/api/auth/callback",
      "/api/rooms",
      "/assets/missing.js",
      "/editor",
      "/editor/a/b",
      "/editor/%",
      "/editor/%E0%A4%A",
      "/sw.js",
    ])
      expect(parsePath(path)).toBeNull();
  });

  test("the quiz ref is opaque and stable", () => {
    expect(quizRef("Мой квиз")).toBe(quizRef("Мой квиз"));
    expect(quizRef("Мой квиз")).not.toContain("квиз");
  });
});

describe("navigator", () => {
  test("push adds entries, Back returns, state carries only counters", async () => {
    const { history, nav } = start();
    nav.push({ name: "setup" });
    nav.push({ name: "play" });
    expect(history.urls()).toEqual(["/", "/setup", "/play"]);
    expect(JSON.stringify(history.env.state())).toBe('{"mq":1,"idx":2,"layers":0}');
    history.user(-1);
    await settle();
    expect(nav.route().name).toBe("setup");
  });

  test("Back closes only the topmost layer, then the page", async () => {
    const { history, nav } = start();
    nav.push({ name: "library" });
    const settings = layer();
    const keys = layer();
    nav.openLayer(settings.value);
    nav.openLayer(keys.value);
    history.user(-1);
    await settle();
    expect(keys.log.closed).toBe(1);
    expect(settings.log.closed).toBe(0);
    expect(nav.route().name).toBe("library");
    history.user(-1);
    await settle();
    expect(settings.log.closed).toBe(1);
    expect(nav.route().name).toBe("library");
  });

  test("closing a layer by other means pops its entry without navigating", async () => {
    const { history, nav } = start();
    nav.push({ name: "library" });
    const close = nav.openLayer(layer().value);
    close();
    await settle();
    expect(history.at).toBe(1);
    expect(nav.route().name).toBe("library");
  });

  test("a dialog closing and a navigation in the same handler do not double-navigate", async () => {
    const { history, nav } = start();
    const close = nav.openLayer(layer().value);
    close();
    nav.push({ name: "setup" });
    await settle();
    expect(nav.route().name).toBe("setup");
    expect(history.urls().at(history.at)).toBe("/setup");
    expect(history.at).toBe(1);
  });

  test("navigating while a dialog is still open closes it and pops its entry first", async () => {
    const { history, nav } = start();
    const dialog = layer();
    const close = nav.openLayer(dialog.value);
    // The handler navigates before React's cleanup effect has unregistered the dialog.
    nav.push({ name: "play" });
    close();
    await settle();
    expect(dialog.log.closed).toBe(1);
    expect(nav.route().name).toBe("play");
    expect(history.urls()).toEqual(["/", "/play"]);
    expect(history.at).toBe(1);
    expect(nav.idle()).toBe(true);
  });

  test("idle() is false while a dialog is open, so route fixes never close it", async () => {
    const { nav } = start();
    const close = nav.openLayer(layer().value);
    expect(nav.idle()).toBe(false);
    close();
    await settle();
    expect(nav.idle()).toBe(true);
  });

  test("StrictMode: unregister then re-register in one tick keeps one entry", async () => {
    const { history, nav } = start();
    const first = nav.openLayer(layer().value);
    first();
    nav.openLayer(layer().value);
    await settle();
    expect(history.at).toBe(1);
    expect(nav.depth).toBe(1);
  });

  test("Back with a locked top dialog keeps it open and reports it", async () => {
    const { history, nav } = start();
    const busy = layer({ locked: () => true });
    nav.openLayer(busy.value);
    history.user(-1);
    await settle();
    expect(busy.log.closed).toBe(0);
    expect(busy.log.refused).toBe(1);
    expect(nav.depth).toBe(1);
    expect(history.at).toBe(1);
  });

  test("Forward into a layer entry whose dialog has closed steps back off it", async () => {
    const { history, nav } = start();
    nav.openLayer(layer().value);
    history.user(-1);
    await settle();
    history.user(1);
    await settle();
    await settle();
    expect(history.at).toBe(0);
    expect(nav.depth).toBe(0);
  });

  test("the guard keeps the page on Back and leaves one history entry", async () => {
    const { history, nav } = start();
    nav.push({ name: "setup" });
    nav.replace({ name: "play" });
    let asked = 0;
    nav.setGuard((target) => {
      asked += 1;
      return target?.name === "home";
    });
    history.user(-1);
    await settle();
    expect(asked).toBe(1);
    expect(nav.route().name).toBe("play");
    expect(history.urls()).toEqual(["/", "/play"]);
    expect(history.at).toBe(1);
  });

  test("a locked dialog survives a long-press Back to another page", async () => {
    const { history, nav } = start();
    nav.push({ name: "setup" });
    nav.push({ name: "play" });
    const busy = layer({ locked: () => true });
    nav.openLayer(busy.value);
    history.user(-2);
    await settle();
    expect(busy.log.closed).toBe(0);
    expect(busy.log.refused).toBe(1);
    expect(nav.depth).toBe(1);
    expect(nav.route().name).toBe("play");
    expect(history.urls().at(-1)).toBe("/play");
  });

  test("the guard steps forward again instead of pushing a new entry", async () => {
    const { history, nav } = start();
    nav.push({ name: "play" });
    const asked: number[] = [];
    nav.setGuard(
      () => true,
      () => asked.push(history.at),
    );
    const pushes = history.urls().length;
    history.user(-1);
    await settle();
    expect(asked).toEqual([1]); // asked only once the page is back on /play
    expect(nav.route().name).toBe("play");
    expect(history.at).toBe(1);
    expect(history.urls().length).toBe(pushes);
  });

  test("a go() the browser swallows does not block later navigation", async () => {
    const { nav } = start("/", null);
    const deaf = fakeHistory("/play", { mq: 1, idx: 1, layers: 0 }, { deaf: true });
    const second = createNavigator(deaf.env);
    second.start();
    second.back({ name: "home" });
    second.push({ name: "library" });
    expect(second.route().name).toBe("play");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(second.route().name).toBe("library");
    expect(nav.route().name).toBe("home");
  });

  test("an approved leave (programmatic back) skips the guard", async () => {
    const { history, nav } = start();
    nav.push({ name: "play" });
    nav.setGuard(() => true);
    nav.back({ name: "home" });
    await settle();
    expect(nav.route().name).toBe("home");
    expect(history.at).toBe(0);
  });

  test("Forward after leaving reports the page; the app decides about a stale game", async () => {
    const { history, nav } = start();
    nav.push({ name: "play" });
    nav.back({ name: "home" });
    await settle();
    history.user(1);
    await settle();
    expect(nav.route().name).toBe("play");
  });

  test("a reload keeps position and query; leftover layer entries are stepped off", async () => {
    const { history, nav } = start("/play?x=1#h", { mq: 1, idx: 3, layers: 0 });
    expect(nav.route().name).toBe("play");
    expect(history.urls()).toEqual(["/play?x=1#h"]);
    expect(JSON.stringify(history.env.state())).toBe('{"mq":1,"idx":3,"layers":0}');
    const second = start("/library", { mq: 1, idx: 1, layers: 2 });
    await settle();
    expect(second.nav.route().name).toBe("library");
  });

  test("back() on a first entry (deep link) uses the fallback", async () => {
    const { history, nav } = start("/editor/abc");
    nav.back({ name: "library" });
    await settle();
    expect(nav.route().name).toBe("library");
    expect(history.urls()).toEqual(["/library"]);
  });

  test("an unknown path is replaced with home", () => {
    const { history, nav } = start("/nope");
    expect(nav.route().name).toBe("home");
    expect(history.urls()).toEqual(["/"]);
  });
});
