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
  /** How long a programmatic go() may stay silent before the queue is released (default 1500). */
  watchdogMs?: number;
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
  // `blocks` decides (no side effects); `ask` runs once the page is back where it was.
  let guard: { blocks: (target: Route | null) => boolean; ask: () => void } | null = null;
  // Programmatic go() calls whose popstate has not arrived yet, and work waiting behind them.
  let pendingPops = 0;
  const queue: (() => void)[] = [];
  // Layer entries to pop once the current tick settles (lets StrictMode re-register for free).
  let toPop = 0;
  let flushScheduled = false;

  const readRoute = (): Route | null => {
    const parsed = parsePath(env.pathname());
    if (
      parsed?.name === "arena" &&
      new URL(env.url(), "https://quiz.invalid").searchParams.get("host") === "1"
    )
      return { name: "arena", ref: "host" };
    return parsed;
  };
  const emit = (): void => listeners.forEach((listener) => listener());
  const setRoute = (next: Route): void => {
    route = next;
    emit();
  };

  // history.go() can be a no-op (nothing to traverse, a swallowed traversal): without this the
  // queued navigations would wait for a popstate that never comes.
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const disarm = (): void => clearTimeout(watchdog);
  const arm = (): void => {
    disarm();
    watchdog = setTimeout(() => {
      pendingPops = 0;
      cur = read(env.state());
      route = readRoute() ?? route;
      runQueue();
      emit();
    }, env.watchdogMs ?? 1500);
  };
  const goBy = (delta: number): void => {
    pendingPops += 1;
    arm();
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
    const next = readRoute();
    if (pendingPops > 0) {
      pendingPops -= 1;
      cur = entry;
      if (next) route = next;
      if (pendingPops === 0) {
        disarm();
        runQueue();
      } else arm();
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
    // Another page. A locked dialog (work in flight) refuses the traversal: put the entries back.
    if (stack.some((layer) => layer.locked())) {
      const count = stack.length;
      env.push(stateOf({ idx: cur.idx, layers: 0 }), pathOf(route));
      for (let at = 1; at <= count; at += 1) {
        env.push(stateOf({ idx: cur.idx, layers: at }), env.url());
      }
      cur = { idx: cur.idx, layers: count };
      stack.at(-1)?.refused();
      return;
    }
    // Layers of the page we left are closed; the guard may keep us here.
    const open = cur.layers;
    dropLayers();
    if (guard?.blocks(next)) {
      const ask = guard.ask;
      // One plain step back: go forward again instead of pushing (a push without a user gesture
      // may be marked skippable by the browser, and Back would then leave the app). The question
      // opens after that traversal, or its own history entry would cut the forward one off.
      if (cur.idx - entry.idx === 1 && entry.layers === 0 && open === 0) {
        queue.push(ask);
        goBy(1);
        return;
      }
      cur = { idx: cur.idx, layers: 0 };
      env.push(stateOf(cur), pathOf(route));
      ask();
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
      route = readRoute() ?? { name: "home" };
      const known = readRoute() !== null;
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
    /** A restored game opened as the first entry needs an in-app Back target to guard. */
    anchor(fallback: Route): void {
      if (cur.idx !== 0 || pendingPops > 0) return;
      env.replace(stateOf({ idx: 0, layers: 0 }), pathOf(fallback));
      cur = { idx: 1, layers: 0 };
      env.push(stateOf(cur), pathOf(route));
    },
    setGuard(
      blocks: ((target: Route | null) => boolean) | null,
      ask: () => void = () => undefined,
    ): void {
      guard = blocks ? { blocks, ask } : null;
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
