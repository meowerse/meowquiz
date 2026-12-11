import { useState, useSyncExternalStore } from "react";
import { QUIZ_LIMITS } from "../../contracts/quiz";
import type { QuizSummary } from "../../services/library";
import { applyUpdate, subscribeUpdate, updateState } from "../../services/sw-update";
import { BrandMark } from "../icons";
import { Button, Card, ConfirmDialog, Field, IconButton, Notice, Stepper } from "../components";
import { deviceEntryLabel } from "../device-entry";
import { t, type MsgKey } from "../../i18n";
export { SettingsDialog } from "./settings";

const SAVED_GAME_TEXT = {
  get finish() {
    return t("ui.finish");
  },
  get remove() {
    return t("ui.delete");
  },
  get finishTitle() {
    return t("menu.finishTitle");
  },
  finishMessage: (title: string) => t("menu.finishBody", { title }),
  get finishConfirm() {
    return t("ui.finishGame");
  },
  get removeTitle() {
    return t("menu.removeTitle");
  },
  removeMessage: (title: string) => t("menu.removeBody", { title }),
  get removeConfirm() {
    return t("menu.removeConfirm");
  },
  finishLabel: (title: string) => t("menu.finishLabel", { title }),
  removeLabel: (title: string) => t("menu.removeLabel", { title }),
};

const READINESS: Record<string, MsgKey> = {
  installing: "offline.installing",
  ready: "offline.ready",
  updating: "offline.updating",
  failed: "offline.failed",
};

/** Menu only: offline readiness, and a waiting update (applying it reloads, so never mid-game). */
function UpdateNotice() {
  const state = useSyncExternalStore(subscribeUpdate, updateState);
  if (state === "none") return null;
  if (state !== "waiting" && state !== "busy") {
    return (
      <p className="field-hint" data-testid="offline-status" data-state={state} role="status">
        {t(READINESS[state] ?? "offline.failed")}
      </p>
    );
  }
  return (
    <div className="resume-head" data-testid="update-notice" data-state={state}>
      <p className="field-hint" role="status">
        {state === "busy" ? t("offline.closeOthers") : t("offline.updateAvailable")}
      </p>
      <Button variant="ghost" onClick={applyUpdate} data-testid="update-apply">
        {t("offline.update")}
      </Button>
    </div>
  );
}

export function Menu({
  quizzes,
  selectedId,
  onSelect,
  teamCount,
  onTeamCount,
  onStart,
  onEditor,
  onOpenViewer,
  viewerConnected,
  resume,
  onResume,
  onFinish,
  onDelete,
  onSettings,
  onFullscreen,
}: {
  quizzes: QuizSummary[];
  selectedId: string;
  onSelect: (id: string) => void;
  teamCount: number;
  onTeamCount: (count: number) => void;
  onStart: () => void;
  onEditor: () => void;
  onOpenViewer: () => void;
  viewerConnected: boolean;
  resume: { title: string; answered: number; total: number } | null;
  onResume: () => void;
  onFinish: () => void;
  onDelete: () => void;
  onSettings: () => void;
  onFullscreen: () => void;
}) {
  const selected = quizzes.find((quiz) => quiz.id === selectedId) ?? null;
  // A saved unfinished game is overwritten by a new one: ask first.
  const [confirmNew, setConfirmNew] = useState(false);
  const [confirmSaved, setConfirmSaved] = useState<"finish" | "delete" | null>(null);

  return (
    <main className="app app-menu">
      <a className="skip-link" href="#main">
        {t("menu.skipToContent")}
      </a>
      <header className="toolbar">
        <div className="menu-heading">
          <div className="menu-brand">
            <BrandMark size={32} />
            <h1 className="brand-name">MeowQuiz</h1>
          </div>
          <UpdateNotice />
        </div>
        <div className="toolbar-actions">
          {viewerConnected ? (
            <span className="viewer-status is-live" data-testid="viewer-status">
              <span className="live-dot" aria-hidden="true" />
              {t("ui.projector")}
            </span>
          ) : null}
          <IconButton name="maximize" label={t("ui.fullscreen")} onClick={onFullscreen} />
          <IconButton name="monitor" label={deviceEntryLabel()} onClick={onOpenViewer} />
          <IconButton name="settings" label={t("ui.settings")} onClick={onSettings} />
        </div>
      </header>

      <section className="menu-panel" id="main">
        <Card className="launch-card">
          {resume ? (
            <section className="resume-block" aria-labelledby="resume-heading">
              <div className="resume-info">
                <div className="resume-head">
                  <span className="eyebrow" id="resume-heading">
                    {t("menu.unfinished")}
                  </span>
                  <span className="value-chip tabular">
                    {resume.answered} / {resume.total}
                  </span>
                </div>
                <p className="resume-title" title={resume.title}>
                  {resume.title}
                </p>
                <progress
                  className="resume-progress"
                  value={resume.answered}
                  max={Math.max(resume.total, 1)}
                  aria-label={t("menu.progress", {
                    answered: resume.answered,
                    total: resume.total,
                  })}
                />
              </div>
              <div className="resume-actions">
                <Button variant="primary" icon="play" onClick={onResume} data-testid="resume-game">
                  {t("menu.continue")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => setConfirmSaved("finish")}
                  aria-label={SAVED_GAME_TEXT.finishLabel(resume.title)}
                  data-testid="finish-saved"
                >
                  {SAVED_GAME_TEXT.finish}
                </Button>
                <Button
                  variant="danger"
                  icon="trash"
                  onClick={() => setConfirmSaved("delete")}
                  aria-label={SAVED_GAME_TEXT.removeLabel(resume.title)}
                  data-testid="delete-saved"
                >
                  {SAVED_GAME_TEXT.remove}
                </Button>
              </div>
            </section>
          ) : null}

          {resume ? <div className="card-divider" role="separator" /> : null}

          <section className="launch-section" aria-labelledby="new-game-heading">
            {resume ? (
              <p className="eyebrow" id="new-game-heading">
                {t("menu.newGame")}
              </p>
            ) : null}
            <Field label={t("menu.quiz")}>
              <select
                className="input"
                value={selectedId}
                onChange={(event) => onSelect(event.target.value)}
                data-testid="quiz-select"
              >
                {quizzes.length === 0 ? <option value="">{t("menu.noQuizzes")}</option> : null}
                {quizzes.map((quiz) => (
                  <option key={quiz.id} value={quiz.id}>
                    {quiz.title}
                    {quiz.playable ? "" : t("editor.draftSuffix")}
                  </option>
                ))}
              </select>
            </Field>
            <p className="hint">{selected ? selected.summary : t("menu.createInEditor")}</p>

            <div className="launch-row">
              <span className="field-label">{t("menu.teams")}</span>
              <Stepper
                value={teamCount}
                min={QUIZ_LIMITS.minTeams}
                max={QUIZ_LIMITS.maxTeams}
                onChange={onTeamCount}
                label={t("menu.teams")}
              />
            </div>

            <div className="launch-actions">
              <Button
                variant={resume ? "secondary" : "primary"}
                icon="play"
                onClick={() => (resume ? setConfirmNew(true) : onStart())}
                disabled={!selected?.playable}
                data-testid="start-game"
              >
                {resume ? t("menu.newGame") : t("menu.startGame")}
              </Button>
              <Button
                variant="secondary"
                icon="settings"
                onClick={onEditor}
                data-testid="open-editor"
              >
                {t("editor.title")}
              </Button>
            </div>
            {selected && !selected.playable ? (
              <Notice
                inline
                tone="danger"
                message={t(selected.readOnly ? "menu.quizReadOnly" : "menu.quizNotReady")}
              />
            ) : null}
          </section>
        </Card>
      </section>
      <ConfirmDialog
        open={confirmSaved === "finish"}
        title={SAVED_GAME_TEXT.finishTitle}
        message={SAVED_GAME_TEXT.finishMessage(resume?.title ?? "")}
        confirmLabel={SAVED_GAME_TEXT.finishConfirm}
        tone="primary"
        onConfirm={() => {
          setConfirmSaved(null);
          onFinish();
        }}
        onCancel={() => setConfirmSaved(null)}
      />
      <ConfirmDialog
        open={confirmSaved === "delete"}
        title={SAVED_GAME_TEXT.removeTitle}
        message={SAVED_GAME_TEXT.removeMessage(resume?.title ?? "")}
        confirmLabel={SAVED_GAME_TEXT.removeConfirm}
        onConfirm={() => {
          setConfirmSaved(null);
          onDelete();
        }}
        onCancel={() => setConfirmSaved(null)}
      />
      <ConfirmDialog
        open={confirmNew}
        title={t("menu.startNewTitle")}
        message={t("menu.startNewBody")}
        confirmLabel={t("menu.newGame")}
        tone="primary"
        onConfirm={() => {
          setConfirmNew(false);
          onStart();
        }}
        onCancel={() => setConfirmNew(false)}
      />
    </main>
  );
}
