import { useEffect, useRef, useSyncExternalStore } from "react";
import { createNavigator, type HistoryEnv } from "./navigation";
import type { Route } from "./routes";

const browser: HistoryEnv = {
  state: () => history.state as unknown,
  url: () => location.pathname + location.search + location.hash,
  pathname: () => location.pathname,
  push: (state, url) => history.pushState(state, "", url),
  replace: (state, url) => history.replaceState(state, "", url),
  go: (delta) => history.go(delta),
  onPop(listener) {
    globalThis.addEventListener("popstate", listener);
    return () => globalThis.removeEventListener("popstate", listener);
  },
};

/** The one navigator of the host window. The audience window never starts it. */
export const nav = createNavigator(browser);
export const HOME: Route = { name: "home" };

export function useRoute(): Route {
  return useSyncExternalStore(nav.subscribe, nav.route);
}

/** True once a navigation settled: effects that react to the route wait for it. */
export function useNavIdle(): boolean {
  return useSyncExternalStore(nav.subscribe, nav.idle);
}

/**
 * An in-page layer (modal dialog, connect screen) that owns one history entry while `active`:
 * browser Back closes it, closing it any other way pops the entry.
 */
export function useHistoryLayer(
  active: boolean,
  close: () => void,
  locked: () => boolean = () => false,
  refused: () => void = () => undefined,
): void {
  const latest = useRef({ close, locked, refused });
  latest.current = { close, locked, refused };
  useEffect(() => {
    if (!active) return undefined;
    return nav.openLayer({
      close: () => latest.current.close(),
      locked: () => latest.current.locked(),
      refused: () => latest.current.refused(),
    });
  }, [active]);
}
