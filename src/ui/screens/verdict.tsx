import { useEffect } from "react";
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
  const tone = verdict.correct ? "is-correct" : "is-wrong";

  useEffect(() => {
    if (readOnly) return undefined;
    // Modal behaviour for the operator's own window: nothing behind it can be reached
    // while it is open, and focus returns to where it was.
    const previous = document.activeElement as HTMLElement | null;
    const behind = [...document.querySelectorAll<HTMLElement>(".app")];
    for (const element of behind) element.inert = true;
    const onKey = (event: KeyboardEvent): void => {
      // A held key must not dismiss a verdict that just appeared, and a focused
      // button (Отменить, Дальше) keeps its own Enter/Space activation.
      if (
        event.repeat ||
        (event.target as HTMLElement | null)?.closest("button, a, [role='button']")
      )
        return;
      if (event.key === " " || event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        onContinue?.();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => {
      globalThis.removeEventListener("keydown", onKey);
      for (const element of behind) element.inert = false;
      if (previous?.isConnected) previous.focus();
    };
  }, [onContinue, readOnly]);

  return (
    <section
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
