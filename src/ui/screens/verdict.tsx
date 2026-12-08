import { useEffect, useRef } from "react";
import type { VerdictInfo } from "../../contracts/session";
import { Button } from "../components";
import { Icon } from "../icons";

/**
 * Full-screen result: the projector always, and the operator's own window when no
 * projector is open. With a projector the operator keeps the compact `VerdictBar`.
 */
export function Verdict({
  verdict,
  onContinue,
  onUndo,
  readOnly = false,
}: {
  verdict: VerdictInfo;
  onContinue?: () => void;
  onUndo?: () => void;
  readOnly?: boolean;
}) {
  const screen = useRef<HTMLElement>(null);
  // Read during the first render: the child's autoFocus has not run yet at that point.
  const opener = useRef<HTMLElement | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = document.activeElement as HTMLElement | null;
  // The latest callback without re-running the modal effect on every operator render.
  const continueRef = useRef(onContinue);
  continueRef.current = onContinue;
  const tone = verdict.correct ? "is-correct" : "is-wrong";

  useEffect(() => {
    if (readOnly) return undefined;
    // Modal behaviour for the operator's own window: nothing behind it can be reached
    // while it is open, and focus returns to the opener if it still exists.
    const previous = opener.current;
    const behind = [...document.querySelectorAll<HTMLElement>(".app")];
    for (const element of behind) element.inert = true;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Tab") {
        // Focus trap: the page behind is inert, so cycle within the verdict's buttons.
        const buttons = [...(screen.current?.querySelectorAll<HTMLElement>("button") ?? [])];
        const first = buttons[0];
        const last = buttons.at(-1);
        if (!first || !last) return;
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !buttons.includes(active as HTMLElement))) {
          event.preventDefault();
          last.focus();
        } else if (
          !event.shiftKey &&
          (active === last || !buttons.includes(active as HTMLElement))
        ) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.repeat) return; // a held key must not dismiss a verdict that just appeared
      // Escape always continues; Space/Enter on a focused button keep that button's own action.
      const onButton = (event.target as HTMLElement | null)?.closest("button, a, [role='button']");
      if (event.key === "Escape" || (!onButton && (event.key === " " || event.key === "Enter"))) {
        event.preventDefault();
        continueRef.current?.();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => {
      globalThis.removeEventListener("keydown", onKey);
      for (const element of behind) element.inert = false;
      // The opener if it is still in the document, else the board itself.
      const target = previous?.isConnected
        ? previous
        : document.querySelector<HTMLElement>("main.app");
      if (target) {
        if (!target.matches("button, a, input, select, textarea, [tabindex]")) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    };
  }, [readOnly]);

  return (
    <section
      ref={screen}
      {...(readOnly ? {} : { role: "dialog", "aria-modal": true })}
      className={`verdict-screen ${tone} ${readOnly ? "is-embedded" : ""}`.trim()}
      data-testid="verdict-screen"
      data-verdict={verdict.correct ? "correct" : "wrong"}
      aria-label={verdict.correct ? "Верно" : "Неверно"}
    >
      <div className="verdict-mark" aria-hidden="true">
        <Icon name={verdict.correct ? "thumbUp" : "thumbDown"} size={72} />
      </div>
      <h1 className="eyebrow verdict-headline">{verdict.correct ? "Верно" : "Неверно"}</h1>
      <p className="verdict-award tabular">{verdict.correct ? `+${verdict.awarded}` : "0"}</p>
      <p className="verdict-team">{verdict.teamName}</p>
      {readOnly ? null : (
        <div className="verdict-actions">
          {onUndo ? (
            <Button variant="ghost" icon="undo" onClick={onUndo}>
              Отменить
            </Button>
          ) : null}
          <Button variant="primary" onClick={onContinue} autoFocus>
            Дальше
          </Button>
        </div>
      )}
    </section>
  );
}

/**
 * Operator-side verdict: a docked bar, not a takeover. The board stays visible
 * so the host can keep hosting while the projector celebrates.
 */
export function VerdictBar({
  verdict,
  onContinue,
  onUndo,
}: {
  verdict: VerdictInfo;
  onContinue: () => void;
  onUndo?: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("dialog, input, textarea, select")) return;
      if (target?.closest("button, a, [role='button']")) return;
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        onContinue();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [onContinue]);

  return (
    <aside
      className={`verdict-bar ${verdict.correct ? "is-correct" : "is-wrong"}`}
      data-testid="verdict-bar"
      data-verdict={verdict.correct ? "correct" : "wrong"}
      aria-live="polite"
    >
      <span className="verdict-bar-mark" aria-hidden="true">
        <Icon name={verdict.correct ? "thumbUp" : "thumbDown"} size={26} />
      </span>
      <span className="verdict-bar-copy">
        <strong>{verdict.correct ? "Верно" : "Неверно"}</strong>
        <span>{verdict.teamName}</span>
      </span>
      <span className="verdict-bar-award tabular">
        {verdict.correct ? `+${verdict.awarded}` : "0"}
      </span>
      <span className="verdict-bar-actions">
        {onUndo ? (
          <Button variant="ghost" icon="undo" onClick={onUndo}>
            Отменить
          </Button>
        ) : null}
        <Button variant="primary" onClick={onContinue} autoFocus>
          Дальше
        </Button>
      </span>
    </aside>
  );
}

/** Docked bar next to a projector; full-screen result when this window is the audience's. */
export function VerdictView({
  docked,
  ...props
}: {
  verdict: VerdictInfo;
  docked: boolean;
  onContinue: () => void;
  onUndo?: () => void;
}) {
  return docked ? <VerdictBar {...props} /> : <Verdict {...props} />;
}
