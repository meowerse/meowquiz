/*
  Centralised navigation over pushState / replaceState / popstate (no router dependency).

  History entries carry `{ mq: 1, idx, layers }`: `idx` is the page position (0 = first app entry),
  `layers` the number of open in-page layers (modal dialogs, the connect screen) that each own one
  extra entry at the same URL. Back therefore closes the topmost layer; closing a layer by any other
  means pops its entry; a navigation made while layers are closing waits for those pops, so a
  dialog closing and the app navigating in the same handler never double-navigate.

  History state holds route-independent counters only: never content, never credentials.
*/
import { parsePath, pathOf, type Route } from "./routes";

export interface HistoryEnv {
  state(): unknown;
  /** pathname + search + hash */
  url(): string;
  pathname(): string;
  push(state: unknown, url: string): void;
  replace(state: unknown, url: string): void;
  go(delta: number): void;
  onPop(listener: () => void): () => void;
}

export interface Layer {
  /** Closes the layer's UI (called when history leaves its entry). */
  close(): void;
  /** True while Esc/Back must be ignored (work in flight). */
  locked(): boolean;
  /** Called when a Back was refused because the layer is locked. */
  refused(): void;
}

interface Entry {
  idx: number;
  layers: number;
}

const read = (state: unknown): Entry => {
  const raw = state as { mq?: unknown; idx?: unknown; layers?: unknown } | null;
  return raw?.mq === 1 && typeof raw.idx === "number" && typeof raw.layers === "number"
    ? { idx: raw.idx, layers: raw.layers }
    : { idx: 0, layers: 0 };
};
const stateOf = (entry: Entry): unknown => ({ mq: 1, ...entry });

export function createNavigator(env: HistoryEnv) {
  let cur: Entry = { idx: 0, layers: 0 };
  let route: Route = { name: "home" };
  let started = false;
  const stack: Layer[] = [];
  const listeners = new Set<() => void>();
  let guard: ((target: Route | null) => boolean) | null = null;
  // Programmatic go() calls whose popstate has not arrived yet, and work waiting behind them.
  let pendingPops = 0;
  const queue: (() => void)[] = [];
  // Layer entries to pop once the current tick settles (lets StrictMode re-register for free).
  let toPop = 0;
  let flushScheduled = false;

  const emit = (): void => listeners.forEach((listener) => listener());
  const setRoute = (next: Route): void => {
    route = next;
    emit();
  };

  const goBy = (delta: number): void => {
    pendingPops += 1;
    env.go(delta);
  };
  const runQueue = (): void => {
    // A job may start another traversal; the rest waits for it.
    for (let job = queue.shift(); job; job = pendingPops === 0 ? queue.shift() : undefined) job();
  };
  /** Every open layer is closed with the page it belongs to; its entries are popped first. */
  const settleLayers = (): void => {
    const open = stack.splice(0);
    toPop += open.length;
    for (const layer of open.toReversed()) layer.close();
    flushLayers();
  };
  const afterPops = (job: () => void): void => {
    settleLayers();
    if (pendingPops === 0) job();
    else queue.push(job);
  };

  function flushLayers(): void {
    if (toPop === 0) return;
    const count = toPop;
    toPop = 0;
    goBy(-count);
  }
  const scheduleFlush = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      flushLayers();
    });
  };

  const dropLayers = (): void => {
    for (const layer of stack.splice(0).toReversed()) layer.close();
  };

  const onPop = (): void => {
    const entry = read(env.state());
    const next = parsePath(env.pathname());
    if (pendingPops > 0) {
      pendingPops -= 1;
      cur = entry;
      if (next) route = next;
      if (pendingPops === 0) runQueue();
      emit();
      return;
    }
    if (entry.idx === cur.idx && next?.name === route.name && next.ref === route.ref) {
      // Same page: only the layer count moved.
      if (entry.layers > stack.length) {
        // Forward into a layer entry whose dialog is gone: step back off it.
        cur = entry;
        goBy(stack.length - entry.layers);
        return;
      }
      while (stack.length > entry.layers) {
        const top = stack.at(-1);
        if (top?.locked()) {
          env.push(stateOf({ idx: cur.idx, layers: stack.length }), env.url());
          cur = { idx: cur.idx, layers: stack.length };
          top.refused();
          return;
        }
        stack.pop();
        top?.close();
      }
      cur = entry;
      return;
    }
    // Another page. Layers of the page we left are closed; the guard may keep us here.
    dropLayers();
    if (guard?.(next)) {
      cur = { idx: cur.idx, layers: 0 };
      env.push(stateOf(cur), pathOf(route));
      return;
    }
    cur = { idx: entry.idx, layers: 0 };
    if (entry.layers > 0) {
      // Landed on a layer entry of the other page (long-press history): step off it.
      goBy(-entry.layers);
    }
    setRoute(next ?? { name: "home" });
  };

  return {
    /** Adopts the current URL (keeps query and hash) and starts listening. Idempotent. */
    start(): void {
      if (started) return;
      started = true;
      const entry = read(env.state());
      route = parsePath(env.pathname()) ?? { name: "home" };
      const known = parsePath(env.pathname()) !== null;
      cur = { idx: entry.idx, layers: 0 };
      env.replace(stateOf(cur), known ? env.url() : "/");
      // A reload keeps the history state: leftover layer entries of the dead page are stepped off.
      if (entry.layers > 0) goBy(-entry.layers);
      env.onPop(onPop);
    },
    get started(): boolean {
      return started;
    },
    route: (): Route => route,
    /** False while a traversal is settling or a dialog is open: route-driven state fixes wait. */
    idle: (): boolean => pendingPops === 0 && queue.length === 0 && stack.length === 0,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Pushes a page entry (no-op when already there). Programmatic: never guarded. */
    push(target: Route): void {
      afterPops(() => {
        if (target.name === route.name && target.ref === route.ref) return;
        cur = { idx: cur.idx + 1, layers: 0 };
        env.push(stateOf(cur), pathOf(target));
        setRoute(target);
      });
    },
    replace(target: Route): void {
      afterPops(() => {
        env.replace(stateOf({ idx: cur.idx, layers: 0 }), pathOf(target));
        cur = { idx: cur.idx, layers: 0 };
        setRoute(target);
      });
    },
    /** Previous in-app entry, or `fallback` when this is the first one (reload, deep link). */
    back(fallback: Route): void {
      afterPops(() => {
        const layers = cur.layers;
        if (cur.idx > 0) goBy(-(layers + 1));
        else if (layers > 0) {
          goBy(-layers);
          queue.push(() => this.replace(fallback));
        } else this.replace(fallback);
      });
    },
    setGuard(next: ((target: Route | null) => boolean) | null): void {
      guard = next;
    },
    /** A layer opened: it owns one history entry until it closes. Returns its unregister. */
    openLayer(layer: Layer): () => void {
      if (!started) return () => undefined;
      stack.push(layer);
      if (toPop > 0) toPop -= 1; // reuse the entry of a layer that closed in the same tick
      else {
        cur = { idx: cur.idx, layers: cur.layers + 1 };
        env.push(stateOf(cur), env.url());
      }
      emit();
      return () => {
        const at = stack.indexOf(layer);
        if (at < 0) return; // history already closed it
        stack.splice(at, 1);
        toPop += 1;
        scheduleFlush();
        emit();
      };
    },
    /** Test hook. */
    get depth(): number {
      return stack.length;
    },
  };
}

export type Navigator = ReturnType<typeof createNavigator>;
