import { useEffect, useRef, useState } from "react";
import type { GameSession } from "../core/session";
import { Button, ConfirmDialog, IconButton, useDialogDismiss } from "./components";
import { t } from "../i18n";

/**
 * Host-side score correction and early finish. Kept in one native dialog so
 * both the board and the results screen can open it without duplicating rules.
 */
export function ScoreDialog({
  open,
  session,
  onChange,
  onClose,
}: {
  open: boolean;
  session: GameSession | null;
  onChange: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const dismiss = useDialogDismiss(onClose);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.returnValue = "cancel";
      dialog.close();
    }
    if (!open) setConfirmFinish(false);
  }, [open]);

  if (!session) return null;

  return (
    <>
      <dialog
        ref={ref}
        className="dialog"
        aria-labelledby="scores-title"
        {...dismiss}
        onClose={onClose}
      >
        <div className="dialog-panel">
          <h2 id="scores-title" className="dialog-title">
            {t("score.title")}
          </h2>
          <ul className="score-edit-list">
            {session.teams.map((team, index) => (
              <li key={`${team.name}-${index}`} className="score-edit-row">
                <span
                  className={`team-dot team-dot-${(team.colorIndex % 5) + 1}`}
                  aria-hidden="true"
                />
                <span className="score-edit-name">{team.name}</span>
                <IconButton
                  name="minus"
                  label={t("score.minus100", { name: team.name })}
                  onClick={() => {
                    session.adjustTeamScore(index, -100);
                    onChange();
                  }}
                />
                <span className="score-edit-value tabular">{team.score}</span>
                <IconButton
                  name="plus"
                  label={t("score.plus100", { name: team.name })}
                  onClick={() => {
                    session.adjustTeamScore(index, 100);
                    onChange();
                  }}
                />
              </li>
            ))}
          </ul>
          <div className="dialog-actions">
            <Button
              variant="danger"
              icon="trophy"
              disabled={session.isFinished()}
              onClick={() => setConfirmFinish(true)}
            >
              {t("ui.finishGame")}
            </Button>
            <Button variant="primary" onClick={onClose}>
              {t("ui.done")}
            </Button>
          </div>
        </div>
      </dialog>

      <ConfirmDialog
        open={confirmFinish}
        title={t("score.finishNowTitle")}
        message={t("score.finishNowBody")}
        confirmLabel={t("ui.finish")}
        onConfirm={() => {
          setConfirmFinish(false);
          session.finishEarly();
          onChange();
          onClose();
        }}
        onCancel={() => setConfirmFinish(false)}
      />
    </>
  );
}
