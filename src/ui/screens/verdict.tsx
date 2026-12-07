import { useEffect } from "react";
import type { VerdictInfo } from "../../contracts/session";
import { Button } from "../components";
import { Icon } from "../icons";

/**
 * Full-screen result for the projector only. The audience gets the celebration
 * edge-to-edge; the operator keeps a compact `VerdictBar` over the board.
 */
export function Verdict({
  verdict,
  onContinue,
  readOnly = false,
}: {
  verdict: VerdictInfo;
  onContinue?: () => void;
  readOnly?: boolean;
}) {
  const tone = verdict.correct ? "is-correct" : "is-wrong";
  const Tag = readOnly ? "section" : "main";

  useEffect(() => {
    if (readOnly) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === " " || event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        onContinue?.();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [onContinue, readOnly]);

  return (
    <Tag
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
        <Button variant="primary" onClick={onContinue} autoFocus>
          Дальше
        </Button>
      )}
    </Tag>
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
