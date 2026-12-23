import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/**
 * Stage transitions (docs/MOTION.md). One shared element, named `hero`, morphs between a board tile
 * and the question / verdict view with the View Transitions API. Without the API, with reduced
 * motion, or in a hidden window the change is applied at once and CSS entrance animations (gated
 * by `@supports not (view-transition-name: none)`) take over.
 */
const HERO = "hero";

/** Which transition currently owns an element's `hero` name: an aborted transition must not strip a newer one's. */
const owner = new WeakMap<HTMLElement, object>();
let active: object | null = null;

export function motionAllowed(): boolean {
  if (typeof document === "undefined" || typeof document.startViewTransition !== "function") {
    return false;
  }
  if (document.hidden || document.documentElement.dataset["reducedMotion"] === "true") return false;
  return !globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function tileElement(themeIndex: number, questionIndex: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-tile="${themeIndex}-${questionIndex}"]`);
}

export const stageElement = (): HTMLElement | null =>
  document.querySelector<HTMLElement>(".question-stage");
export const verdictElement = (): HTMLElement | null =>
  document.querySelector<HTMLElement>(".verdict-screen");

/** Runs `update` (a state change) inside a view transition; `from` is named before, `to` after. */
export function transition(
  update: () => void,
  hero: { from?: HTMLElement | null; to?: () => HTMLElement | null } = {},
): void {
  if (!motionAllowed()) {
    update();
    return;
  }
  const mine = {};
  const named: HTMLElement[] = [];
  const name = (element: HTMLElement | null | undefined): void => {
    if (!element) return;
    element.style.viewTransitionName = HERO;
    owner.set(element, mine);
    named.push(element);
  };
  const release = (element: HTMLElement): void => {
    if (owner.get(element) !== mine) return;
    owner.delete(element);
    element.style.removeProperty("view-transition-name");
  };
  name(hero.from);
  const root = document.documentElement;
  active = mine;
  root.dataset["vt"] = hero.from || hero.to ? "hero" : "fade";
  const running = document.startViewTransition(() => {
    flushSync(update);
    // The old element may survive the update (board under the verdict): one name per snapshot.
    for (const element of named) if (element.isConnected) release(element);
    name(hero.to?.());
  });
  // A newer transition skips this one's animation: `ready` rejects then, which is not an error.
  running.ready.catch(() => undefined);
  void running.finished.finally(() => {
    for (const element of named) release(element);
    if (root.dataset["vt"] && active === mine) delete root.dataset["vt"];
  });
}

interface Staged {
  stage: string;
  open: { themeIndex: number; questionIndex: number } | null;
}

/**
 * The audience replica: delays adopting a new view until the transition has captured the old one.
 * Returns the view to render. Same-stage updates (timer, scores) pass straight through.
 */
export function useStagedView<V extends Staged>(incoming: V | null): V | null {
  const [shown, setShown] = useState(incoming);
  const shownRef = useRef(shown);
  const lastTile = useRef<[number, number] | null>(null);
  // The view a transition is about to adopt. Messages that arrive before it does (the timer
  // starting right after the question opens, a score) update it instead of starting a second
  // transition, which would abort the first and drop its shared element.
  const pending = useRef<{ stage: string; value: V | null } | null>(null);
  useEffect(() => {
    if (incoming === shownRef.current) return;
    if (incoming?.open) lastTile.current = [incoming.open.themeIndex, incoming.open.questionIndex];
    if (incoming && pending.current?.stage === incoming.stage) {
      pending.current.value = incoming;
      return;
    }
    const previous = shownRef.current;
    const tile = lastTile.current;
    const tileTo = (): HTMLElement | null => (tile ? tileElement(tile[0], tile[1]) : null);
    const mine = { stage: incoming?.stage ?? "", value: incoming };
    pending.current = mine;
    const adopt = (): void => {
      if (pending.current !== mine) return;
      pending.current = null;
      shownRef.current = mine.value;
      setShown(mine.value);
    };
    if (!previous || !incoming || previous.stage === incoming.stage) adopt();
    else if (previous.stage === "board" && incoming.stage === "question") {
      transition(adopt, { from: tileTo(), to: stageElement });
    } else if (previous.stage === "question" && incoming.stage === "board") {
      transition(adopt, { from: stageElement(), to: tileTo });
    } else if (previous.stage === "verdict" && incoming.stage === "board") {
      transition(adopt, { from: verdictElement(), to: tileTo });
    } else {
      transition(adopt);
    }
  }, [incoming]);
  return shown;
}

/**
 * After a stage change the element that had focus is gone: park focus on the new screen (never
 * stealing it from something the user already focused), so keys and screen readers continue there.
 * Pass `busy` while the screen is `inert`: that drops focus, so it is parked again afterwards.
 */
export function useStageFocus(selector = "main.app", busy = false): void {
  useEffect(() => {
    if (busy) return;
    let raf: number | undefined;
    let retries = 0;
    const focusMain = (): boolean => {
      const main = document.querySelector<HTMLElement>(selector);
      if (!main) return false;
      main.tabIndex = -1;
      main.focus({ preventScroll: true });
      return true;
    };
    const tick = (): void => {
      raf = undefined;
      const current = document.activeElement;
      const inDialog = Boolean(current?.closest("dialog"));
      const dialogOpen = Boolean(document.querySelector("dialog[open]"));
      if (current && current !== document.body && !inDialog) {
        // A user control (or the already-focused main) wins unless a closing dialog may drop focus.
        if (!dialogOpen) return;
      } else if (!inDialog) {
        if (!focusMain()) return;
      }
      if ((inDialog || dialogOpen) && retries++ < 180) raf = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      if (raf !== undefined) cancelAnimationFrame(raf);
    };
  }, [selector, busy]);
}
