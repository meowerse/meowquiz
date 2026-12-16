import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import type { VerdictInfo } from "../../contracts/session";
import { Button } from "../components";
import { Icon } from "../icons";
import { t } from "../../i18n";
import { verdictRemainingMs } from "../../core/verdict-timer";

/** New user-visible copy, kept in one place for translation. */
const VERDICT_TEXT = {
  get undo() {
    return t("board.undoAnswer");
  },
};

/**
 * Countdown to the automatic return: a bar that drains on the compositor (CSS only, reduced
 * motion shows just the seconds) plus a once-a-second label. A held verdict says so instead.
 */
/** Frozen at mount: the CSS animation owns the drain from here, no per-frame state. */
function DrainBar({ returnAt, returnMs }: { returnAt: number; returnMs: number }) {
  const [style] = useState(() => {
    const left = Math.max(0, returnAt - Date.now());
    return {
      "--return-ms": `${left}ms`,
      "--return-from": String(Math.min(1, left / (returnMs || 1))),
    } as CSSProperties;
  });
  return <span className="verdict-countdown-bar" style={style} />;
}

function VerdictCountdown({ verdict }: { verdict: VerdictInfo }) {
  const [now, setNow] = useState(() => Date.now());
  const armed = verdict.returnAt !== null;
  useEffect(() => {
    if (!armed) return undefined;
    setNow(Date.now());
    const id = globalThis.setInterval(() => setNow(Date.now()), 250);
    return () => globalThis.clearInterval(id);
  }, [armed, verdict.returnAt]);
  const remaining = verdictRemainingMs(verdict, now);
  if (remaining === null) {
    return verdict.returnMs > 0 ? (
      <p className="verdict-countdown is-held" data-testid="verdict-held">
        {t("verdict.held")}
      </p>
    ) : null;
  }
  return (
    <div className="verdict-countdown" data-testid="verdict-countdown" role="timer" aria-live="off">
      <span className="verdict-countdown-label tabular">
        {t("verdict.returnIn", { seconds: Math.max(1, Math.ceil(remaining / 1000)) })}
      </span>
      <span className="verdict-countdown-track" aria-hidden="true">
        <DrainBar returnAt={verdict.returnAt ?? 0} returnMs={verdict.returnMs} />
      </span>
    </div>
  );
}

/**
 * Full-screen result: the projector always, and the operator's own window when no
 * projector is open. With a projector the operator keeps the compact `VerdictBar`.
 */
export function Verdict({
  verdict,
  onContinue,
  onUndo,
  onHold,
  readOnly = false,
}: {
  verdict: VerdictInfo;
  onContinue?: () => void;
  onUndo?: () => void;
  onHold?: () => void;
  readOnly?: boolean;
}) {
  const screen = useRef<HTMLElement>(null);
  const headlineId = useId();
  const awardId = useId();
  const teamId = useId();
  // The latest callback without re-running the modal effect on every operator render.
  const continueRef = useRef(onContinue);
  continueRef.current = onContinue;
  const tone = verdict.correct ? "is-correct" : "is-wrong";

  useEffect(() => {
    if (readOnly) return undefined;
    // Modal behaviour for the operator's own window: nothing behind it can be reached
    // while it is open. The opener (a verdict button of the question screen) is gone by the
    // time this closes, so focus returns to the screen itself, never to a detached element.
    const behind = [...document.querySelectorAll<HTMLElement>(".app")];
    for (const element of behind) element.inert = true;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Tab") {
        // Focus trap: the page behind is inert, so cycle within the verdict's buttons.
        const buttons = [
          ...(screen.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
        ];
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
      const target = document.querySelector<HTMLElement>("main.app");
      if (target) {
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    };
  }, [readOnly]);

  return (
    <section
      ref={screen}
      {...(readOnly
        ? { "aria-label": verdict.correct ? t("verdict.correct") : t("question.wrong") }
        : {
            role: "dialog",
            "aria-modal": true,
            "aria-labelledby": headlineId,
            "aria-describedby": `${awardId} ${teamId}`,
          })}
      className={`verdict-screen ${tone} ${readOnly ? "is-embedded" : ""}`.trim()}
      data-testid="verdict-screen"
      data-verdict={verdict.correct ? "correct" : "wrong"}
    >
      <div className="verdict-mark" aria-hidden="true">
        <Icon name={verdict.correct ? "thumbUp" : "thumbDown"} size={72} />
      </div>
      <h1 className="eyebrow verdict-headline" id={headlineId}>
        {verdict.correct ? t("verdict.correct") : t("question.wrong")}
      </h1>
      <p className="verdict-award tabular" id={awardId}>
        {verdict.correct ? `+${verdict.awarded}` : "0"}
      </p>
      <p className="verdict-team" id={teamId}>
        {verdict.teamName}
      </p>
      <VerdictCountdown verdict={verdict} />
      {readOnly ? null : (
        <div className="verdict-actions">
          {onHold && verdict.returnMs > 0 ? (
            <Button
              variant="ghost"
              onClick={verdict.returnAt === null ? undefined : onHold}
              aria-disabled={verdict.returnAt === null}
              data-testid="verdict-hold"
            >
              {t("verdict.hold")}
            </Button>
          ) : null}
          {onUndo ? (
            <Button variant="ghost" icon="undo" onClick={onUndo}>
              {VERDICT_TEXT.undo}
            </Button>
          ) : null}
          <Button variant="primary" onClick={onContinue} autoFocus>
            {t("verdict.next")}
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
  onHold,
}: {
  verdict: VerdictInfo;
  onContinue: () => void;
  onUndo?: () => void;
  onHold?: () => void;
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
        <strong>{verdict.correct ? t("verdict.correct") : t("question.wrong")}</strong>
        <span>{verdict.teamName}</span>
      </span>
      <span className="verdict-bar-award tabular">
        {verdict.correct ? `+${verdict.awarded}` : "0"}
      </span>
      <VerdictCountdown verdict={verdict} />
      <span className="verdict-bar-actions">
        {onHold && verdict.returnMs > 0 ? (
          <Button
            variant="ghost"
            onClick={verdict.returnAt === null ? undefined : onHold}
            aria-disabled={verdict.returnAt === null}
            data-testid="verdict-hold"
          >
            {t("verdict.hold")}
          </Button>
        ) : null}
        {onUndo ? (
          <Button variant="ghost" icon="undo" onClick={onUndo}>
            {VERDICT_TEXT.undo}
          </Button>
        ) : null}
        <Button variant="primary" onClick={onContinue} autoFocus>
          {t("verdict.next")}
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
  onHold?: () => void;
}) {
  return docked ? <VerdictBar {...props} /> : <Verdict {...props} />;
}
