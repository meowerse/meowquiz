import { useEffect } from "react";
import type { VerdictInfo } from "../../contracts/session";
import { Button } from "../components";
import { Icon } from "../icons";

/**
 * Full-screen result the host keeps on screen until «Дальше». The projector
 * mirrors it, so the audience sees the award instead of an instant board.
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
