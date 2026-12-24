import { useEffect, useRef, useState } from "react";
import type { GameSession } from "../../core/session";
import {
  Button,
  ConfirmDialog,
  IconButton,
  PresenterButton,
  RichText,
  Scoreboard,
  TeamDot,
} from "../components";
import { Icon } from "../icons";
import { useServices } from "../services-context";
import { videoRefs } from "../../core/rich-text";
import { VideoBar, VideoContext, type HostVideo } from "../video";
import { OPTION_LETTERS } from "../../core/text";
import { optionAnswerText } from "../../core/quiz";
import { t } from "../../i18n";
import { useStageFocus } from "../motion";
import { deviceEntryLabel } from "../device-entry";

const LETTERS = OPTION_LETTERS;

/** New user-visible copy of the timer controls, kept in one place for translation. */
const TIMER_TEXT = {
  waiting: (seconds: number) => t("question.startIn", { seconds }),
  get startNow() {
    return t("question.startNow");
  },
  get cancelAuto() {
    return t("question.cancelAuto");
  },
};

function clockLabel(remainingMs: number): string {
  const total = Math.ceil(Math.max(0, remainingMs) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function TimerControl({
  session,
  timerSeconds,
  onStart,
  onPause,
  onResume,
  onReset,
  onTick,
}: {
  session: GameSession;
  timerSeconds: number;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onReset: () => void;
  onTick: () => void;
}) {
  const [clock, setClock] = useState(() => Date.now());
  const tickRef = useRef(onTick);
  tickRef.current = onTick;

  const remaining = Math.max(
    0,
    Math.min(session.timerRemaining(clock), session.timerDuration * 1000),
  );
  const active = session.timerRunning && remaining > 0;
  const waiting = session.timerWaiting;
  const waitSeconds = Math.max(1, Math.ceil(((session.timerStartsAt ?? clock) - clock) / 1000));

  useEffect(() => {
    if (!active && !waiting) {
      setClock(Date.now());
      return undefined;
    }
    const tick = globalThis.setInterval(() => {
      setClock(Date.now());
      // The read-delay ends here: the host window drives it, the projector only follows.
      if (session.tickTimer()) tickRef.current();
    }, 250);
    return () => globalThis.clearInterval(tick);
  }, [active, waiting, session, session.timerDeadline]);

  if (session.timerDuration === 0 && timerSeconds <= 0) return null;

  if (session.timerDuration === 0) {
    return (
      <Button variant="ghost" icon="timer" onClick={onStart} data-testid="timer-start">
        {t("question.timerLabel", { timerSeconds })}
      </Button>
    );
  }

  return (
    <span className="timer-group">
      <span
        className={`timer-chip tabular ${remaining <= 0 ? "is-finished" : ""}`.trim()}
        data-testid="operator-timer"
        role="timer"
        aria-live="off"
      >
        <Icon name="timer" size={16} />
        {clockLabel(remaining)}
        {waiting ? (
          <span data-testid="operator-timer-wait">{TIMER_TEXT.waiting(waitSeconds)}</span>
        ) : null}
      </span>
      {active ? (
        <IconButton name="pause" label={t("question.pauseTimer")} onClick={onPause} />
      ) : (
        <IconButton
          name="play"
          label={waiting ? TIMER_TEXT.startNow : t("question.resumeTimer")}
          onClick={onResume}
          disabled={remaining <= 0}
        />
      )}
      <IconButton
        name="refresh"
        label={waiting ? TIMER_TEXT.cancelAuto : t("question.resetTimer")}
        onClick={onReset}
      />
    </span>
  );
}

/**
 * Host question screen. Without a projector it is the familiar full stage.
 * With one connected it becomes a compact cockpit: laptop-sized prompt, a
 * private answer card that the audience never sees, and verdict controls that
 * stay one click away.
 */
export function Question({
  session,
  video,
  onReveal,
  onPick,
  onToggle,
  onResolve,
  onCancel,
  onOpenViewer,
  viewerConnected,
  presenter = false,
  onPresenter,
  timerSeconds,
  onTimerStart,
  onTimerPause,
  onTimerResume,
  onTimerReset,
  onTimerTick,
}: {
  session: GameSession;
  video: HostVideo;
  onReveal: () => void;
  onPick: (index: number) => void;
  onToggle: (index: number) => void;
  onResolve: (correct: boolean) => void;
  onCancel: () => void;
  onOpenViewer: () => void;
  viewerConnected: boolean;
  presenter?: boolean;
  onPresenter: () => void;
  timerSeconds: number;
  onTimerStart: () => void;
  onTimerPause: () => void;
  onTimerResume: () => void;
  onTimerReset: () => void;
  onTimerTick: () => void;
}) {
  useStageFocus();
  const { storage } = useServices();
  const { quiz } = session;
  const question = session.currentQuestion;
  const choice = question?.type === "choice" ? question : null;
  const multi = question?.type === "multi" ? question : null;
  const optionsQuestion = choice ?? multi;
  const canResolve = session.reveal || viewerConnected;
  // Keyboard picks are two-step (digit selects, same digit or Enter/Space confirms) so a
  // stray key cannot irrevocably reveal the answer to the room. Clicks stay one action.
  const [armed, setArmed] = useState<number | null>(null);
  // After a reveal, leaving the question would let it be re-opened: confirm, then score 0.
  const [confirmLeave, setConfirmLeave] = useState(false);
  const openKey = `${session.open?.themeIndex}:${session.open?.questionIndex}`;
  useEffect(() => setArmed(null), [openKey]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("dialog")) return;
      // Auto-repeat and browser chords must never arm or confirm a pick (a held key would reveal the answer).
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (session.reveal) setConfirmLeave(true);
        else onCancel();
        return;
      }
      // Space/Enter on a focused button must activate that button, not the
      // global shortcut. Digits and Escape keep working after a mouse click.
      if (
        target?.closest("button, a, [role='button']") &&
        (event.key === " " || event.key === "Enter")
      ) {
        return;
      }
      if (target?.closest("input, select, textarea")) return;
      if (!session.reveal) {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          if (!choice) onReveal();
          else if (armed !== null) onPick(armed);
          return;
        }
        if (choice && /^[1-6]$/.test(event.key)) {
          const index = Number(event.key) - 1;
          if (index < choice.options.length) {
            event.preventDefault();
            if (armed === index) onPick(index);
            else setArmed(index);
          }
        } else if (multi && /^[1-6]$/.test(event.key)) {
          const index = Number(event.key) - 1;
          if (index < multi.options.length) {
            event.preventDefault();
            onToggle(index);
          }
        } else if (
          !choice &&
          !multi &&
          viewerConnected &&
          (event.key === "1" || event.key === "2")
        ) {
          // In cockpit mode the host may judge a text question without
          // revealing it first; the projector still shows the full verdict.
          event.preventDefault();
          onResolve(event.key === "1");
        }
        return;
      }
      if (event.key === "1") {
        event.preventDefault();
        onResolve(true);
      } else if (event.key === "2") {
        event.preventDefault();
        onResolve(false);
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [
    armed,
    choice,
    multi,
    onCancel,
    onPick,
    onReveal,
    onResolve,
    onToggle,
    session,
    session.reveal,
    viewerConnected,
  ]);

  if (!question) return null;
  const value = session.currentValue();

  const revealButton = (
    <Button
      variant="primary"
      icon="eye"
      onClick={onReveal}
      data-testid="reveal-answer"
      disabled={session.reveal}
    >
      {session.reveal ? t("question.answerOpen") : t("settings.keyReveal")}
    </Button>
  );

  const verdictButtons = canResolve ? (
    <div className="verdict-row">
      <Button
        variant="success"
        icon="check"
        onClick={() => onResolve(true)}
        data-testid="verdict-correct"
      >
        {t("question.correctPlus", { value })}
      </Button>
      <Button
        variant="danger"
        icon="x"
        onClick={() => onResolve(false)}
        data-testid="verdict-wrong"
      >
        {t("question.wrong")}
      </Button>
    </div>
  ) : null;

  const answerText = question.type === "text" ? question.answer : optionAnswerText(question);

  const keyHint = !optionsQuestion
    ? t("question.keysText")
    : session.reveal
      ? t("question.keysVerdict")
      : multi
        ? "1–" + multi.options.length + t("question.keysMulti")
        : armed !== null
          ? t("question.armed", { armed: LETTERS[armed] ?? armed + 1 })
          : "1–" + (choice?.options.length ?? 0) + t("question.keysChoice");

  const options = optionsQuestion ? (
    <div className={`options-grid ${viewerConnected ? "cockpit-options" : ""}`.trim()}>
      {optionsQuestion.options.map((option, index) => {
        const isCorrect = multi
          ? multi.correctIndexes.includes(index)
          : choice
            ? index === choice.correctIndex
            : false;
        const picked = multi
          ? session.pickedOptions.includes(index)
          : choice
            ? index === session.pickedOption
            : false;
        const state = session.reveal
          ? isCorrect
            ? "is-correct"
            : picked
              ? "is-wrong"
              : "is-dim"
          : picked || (choice !== null && index === armed)
            ? "is-picked"
            : "";
        return (
          <button
            type="button"
            key={index}
            className={`option-card ${state}`.trim()}
            aria-pressed={session.reveal ? undefined : state === "is-picked"}
            disabled={session.reveal}
            onClick={() => (multi ? onToggle(index) : onPick(index))}
            data-testid={`option-${index}`}
          >
            <span className="option-key" aria-hidden="true">
              {LETTERS[index] ?? String(index + 1)}
            </span>
            <span className="option-text">
              <RichText text={option} storage={storage} quizId={quiz.id} video={`o${index}`} />
            </span>
            {state === "is-correct" || state === "is-wrong" ? (
              <span className="option-outcome">
                <Icon name={state === "is-correct" ? "check" : "x"} size={22} />
                <span className="visually-hidden">
                  {state === "is-correct" ? t("verdict.correct") : t("question.wrong")}
                </span>
              </span>
            ) : viewerConnected && isCorrect ? (
              <span className="option-host-tag" data-testid={`option-host-tag-${index}`}>
                <Icon name="check" size={18} />
                <span className="visually-hidden">{t("question.correctWord")}</span>
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  ) : null;

  const videoSlots = [
    ["q", question.text, t("video.question")] as const,
    ...(optionsQuestion?.options ?? []).map(
      (option, index) =>
        [`o${index}`, option, t("video.option", { letter: LETTERS[index] ?? index + 1 })] as const,
    ),
    ...(session.reveal && !optionsQuestion ? [["a", answerText, t("video.answer")] as const] : []),
  ].flatMap(([field, source, name]) =>
    videoRefs(source).map((_, index, all) => ({
      slot: `${field}:${index}`,
      label: all.length > 1 ? t("video.nth", { name, n: index + 1 }) : name,
    })),
  );

  return (
    <VideoContext.Provider value={video.stage}>
      <main className={`app question-screen ${viewerConnected ? "is-cockpit" : ""}`.trim()}>
        {presenter ? (
          <header className="toolbar">
            <div className="toolbar-actions">
              <TimerControl
                session={session}
                timerSeconds={timerSeconds}
                onStart={onTimerStart}
                onPause={onTimerPause}
                onResume={onTimerResume}
                onReset={onTimerReset}
                onTick={onTimerTick}
              />
              <PresenterButton active onToggle={onPresenter} />
            </div>
          </header>
        ) : (
          <header className="toolbar">
            <Button
              variant="ghost"
              icon="back"
              onClick={() => (session.reveal ? setConfirmLeave(true) : onCancel())}
            >
              {t("question.toBoard")}
            </Button>
            <div className="toolbar-title-group">
              <span className="hint">
                {session.currentThemeName} ·{" "}
                <span className="tabular">{t("ui.pointsShort", { value })}</span>
              </span>
              {viewerConnected ? (
                <span className="viewer-status is-live" data-testid="viewer-status">
                  <span className="live-dot" aria-hidden="true" />
                  {t("board.projectorLive")}
                </span>
              ) : null}
            </div>
            <div className="toolbar-actions">
              {session.currentTeam ? (
                <span className="turn-chip turn-chip-inline">
                  <span className="turn-label">{t("question.answering")}</span>
                  <TeamDot colorIndex={session.currentTeam.colorIndex} />
                  <span className="turn-team">{session.currentTeam.name}</span>
                </span>
              ) : null}
              <TimerControl
                session={session}
                timerSeconds={timerSeconds}
                onStart={onTimerStart}
                onPause={onTimerPause}
                onResume={onTimerResume}
                onReset={onTimerReset}
                onTick={onTimerTick}
              />
              <IconButton
                name="monitor"
                label={deviceEntryLabel()}
                onClick={(event) => {
                  // Blur so Enter/Space (reveal, confirm) cannot re-activate this button, and the
                  // Devices sheet, which restores focus on close, hands it back to the page.
                  event.currentTarget.blur();
                  onOpenViewer();
                }}
              />
              {viewerConnected ? null : <PresenterButton active={false} onToggle={onPresenter} />}
            </div>
          </header>
        )}

        {viewerConnected ? (
          <section className="cockpit" data-testid="host-cockpit">
            <div className="cockpit-main">
              <p className="eyebrow">{t("question.forPoints", { value })}</p>
              <h1 className="question-text cockpit-question">
                <RichText
                  text={question.text}
                  storage={storage}
                  quizId={quiz.id}
                  video="q"
                  zoomable
                />
              </h1>
              {options}
              {!session.reveal && choice ? (
                <p className="hint">{t("question.pickOption")}</p>
              ) : null}
              {!session.reveal && multi ? (
                <p className="hint">{t("question.pickOptions")}</p>
              ) : null}
            </div>

            <aside
              className="host-card"
              data-testid="host-answer"
              aria-label={t("question.hostAnswer")}
            >
              <header className="host-card-head">
                <span className="host-card-title">
                  <Icon name="eye" size={16} />
                  {t("question.hostOnly")}
                </span>
                <span
                  className={`host-card-state ${session.reveal ? "is-open" : ""}`.trim()}
                  data-testid="host-answer-state"
                >
                  {session.reveal
                    ? t("question.shownToAudience")
                    : t("question.hiddenFromAudience")}
                </span>
              </header>
              <p className="host-answer-text">
                <RichText
                  text={answerText}
                  storage={storage}
                  quizId={quiz.id}
                  {...(session.reveal && !optionsQuestion ? { video: "a" } : {})}
                />
              </p>
              {multi && session.reveal && session.pickedCorrect !== null ? (
                <p className="hint" data-testid="multi-picked-verdict">
                  {session.pickedCorrect ? t("question.setMatch") : t("question.setMismatch")}
                </p>
              ) : null}
              {question.notes ? (
                <p className="host-notes" data-testid="host-notes">
                  <span>{t("question.note")}</span>
                  {question.notes}
                </p>
              ) : null}
              <div className="host-card-actions">
                {revealButton}
                {verdictButtons}
              </div>
              <p className="hint host-card-hint">{keyHint}</p>
            </aside>
          </section>
        ) : (
          <section className="question-stage" data-testid="question-stage">
            <h1 className="question-text">
              <RichText
                text={question.text}
                storage={storage}
                quizId={quiz.id}
                video="q"
                zoomable
              />
            </h1>

            {options}

            {session.reveal ? (
              question.type === "text" ? (
                <div className="answer-panel" data-testid="answer-panel">
                  <p className="eyebrow">{t("editor.answer")}</p>
                  <p className="answer-text">
                    <RichText
                      text={answerText}
                      storage={storage}
                      quizId={quiz.id}
                      video="a"
                      zoomable
                    />
                  </p>
                  {question.notes && !presenter ? (
                    <p className="host-notes" data-testid="host-notes">
                      <span>{t("question.hostNote")}</span>
                      {question.notes}
                    </p>
                  ) : null}
                </div>
              ) : (multi && session.pickedCorrect !== null) || (question.notes && !presenter) ? (
                <div className="answer-panel answer-panel-compact" data-testid="answer-panel">
                  {multi && session.pickedCorrect !== null ? (
                    <p className="hint" data-testid="multi-picked-verdict">
                      {session.pickedCorrect ? t("question.setMatch") : t("question.setMismatch")}
                    </p>
                  ) : null}
                  {question.notes && !presenter ? (
                    <p className="host-notes" data-testid="host-notes">
                      <span>{t("question.hostNote")}</span>
                      {question.notes}
                    </p>
                  ) : null}
                </div>
              ) : null
            ) : (
              <div className="question-actions">{revealButton}</div>
            )}

            {session.reveal ? verdictButtons : null}
          </section>
        )}

        {videoSlots.length > 0 ? <VideoBar video={video} slots={videoSlots} /> : null}

        <Scoreboard teams={session.activeTeams} currentTeamId={session.currentTeamId} />
        <ConfirmDialog
          open={confirmLeave}
          title={t("question.closeTitle")}
          message={t("question.closeBody")}
          confirmLabel={t("question.closeConfirm")}
          tone="primary"
          onConfirm={() => {
            setConfirmLeave(false);
            onResolve(false);
          }}
          onCancel={() => setConfirmLeave(false)}
        />
      </main>
    </VideoContext.Provider>
  );
}
