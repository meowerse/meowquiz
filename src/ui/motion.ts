import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { latestWins } from "./latest-wins";

/**
 * Stage transitions (docs/MOTION.md). One shared element, named `hero`, morphs between a board tile
 * and the question / verdict view with the View Transitions API. Without the API, with reduced
 * motion, or in a hidden window the change is applied at once and CSS entrance animations (gated
 * by `@supports not (view-transition-name: none)`) take over.
 */
const HERO = "hero";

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
  const named: HTMLElement[] = [];
  const name = (element: HTMLElement | null | undefined): void => {
    if (!element) return;
    element.style.viewTransitionName = HERO;
    named.push(element);
  };
  name(hero.from);
  const root = document.documentElement;
  root.dataset["vt"] = hero.from || hero.to ? "hero" : "fade";
  const running = document.startViewTransition(() => {
    flushSync(update);
    // The old element may survive the update (board under the verdict): one name per snapshot.
    for (const element of named)
      if (element.isConnected) element.style.removeProperty("view-transition-name");
    name(hero.to?.());
  });
  void running.finished.finally(() => {
    for (const element of named) element.style.removeProperty("view-transition-name");
    delete root.dataset["vt"];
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
  const staged = useRef(
    latestWins<V | null>((view) => {
      shownRef.current = view;
      setShown(view);
    }),
  );
  useEffect(() => {
    if (incoming === shownRef.current) return;
    const previous = shownRef.current;
    if (incoming?.open) lastTile.current = [incoming.open.themeIndex, incoming.open.questionIndex];
    const tile = lastTile.current;
    const tileTo = (): HTMLElement | null => (tile ? tileElement(tile[0], tile[1]) : null);
    staged.current.request(incoming, (adopt) => {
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
    });
  }, [incoming]);
  return shown;
}

/**
 * After a stage change the element that had focus is gone: park focus on the new screen (never
 * stealing it from something the user already focused), so keys and screen readers continue there.
 */
export function useStageFocus(): void {
  useEffect(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const main = document.querySelector<HTMLElement>("main.app");
    if (!main) return;
    main.tabIndex = -1;
    main.focus({ preventScroll: true });
  }, []);
}
