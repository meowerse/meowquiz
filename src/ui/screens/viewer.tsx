import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { VideoContext, type VideoStage } from "../video";
import type { SessionView } from "../../contracts/session";
import { useViewerSession } from "../../sync/viewer";
import { applyAppearance } from "../../services/appearance";
import { applyBackgroundVars, readBackgroundBlob } from "../../services/backgrounds";
import { DENSE_TEAMS, Eyebrow, RichText, Scoreboard, TeamDot } from "../components";
import { Icon } from "../icons";
import { useServices } from "../services-context";
import { isViewerFullscreen, toggleViewerFullscreen } from "../../services/shell";
import { useStagedView } from "../motion";
import { Verdict } from "./verdict";
import { OPTION_LETTERS } from "../../core/text";
import { t } from "../../i18n";
import { useLanguage } from "../../i18n/react";

const LETTERS = OPTION_LETTERS;

function clockLabel(remainingMs: number): string {
  const total = Math.ceil(Math.max(0, remainingMs) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function ViewerBoard({ view }: { view: SessionView }) {
  if (!view.quiz) return null;
  const themes = view.quiz.themes;
  const rows = Math.max(1, ...themes.map((theme) => theme.questions.length));
  const cells = [
    ...themes.map((theme, index) => (
      <div className="board-header" key={`theme-${index}`} title={theme.name}>
        {theme.name}
      </div>
    )),
    ...Array.from({ length: rows }).flatMap((_, questionIndex) =>
      themes.map((theme, themeIndex) => {
        const question = theme.questions[questionIndex];
        const key = `${themeIndex}-${questionIndex}`;
        if (!question) return <div className="board-tile is-empty" key={key} aria-hidden="true" />;
        const answered = view.answered.includes(`${themeIndex}:${questionIndex}`);
        return (
          <div
            role="img"
            className={`board-tile ${answered ? "is-answered" : ""}`.trim()}
            key={key}
            data-tile={`${themeIndex}-${questionIndex}`}
            aria-label={t(answered ? "board.tileAnswered" : "board.tileLabel", {
              name: theme.name,
              questionIndex: (questionIndex + 1) * 100,
            })}
          >
            <span className="board-value tabular">{(questionIndex + 1) * 100}</span>
            {answered ? (
              <span className="board-done">
                <Icon name="check" size={18} />
              </span>
            ) : null}
          </div>
        );
      }),
    ),
  ];
  return (
    <div
      className="board-grid"
      data-testid="viewer-board"
      data-columns={themes.length}
      data-rows={rows}
    >
      {cells}
    </div>
  );
}

/** Long prompts shrink the projector type (area ~ length), floored so it stays readable. */
function fitFactor(text: string): number {
  return text.length <= 90 ? 1 : Math.max(0.5, Math.sqrt(90 / text.length));
}

/** Long option labels shrink card type without changing the grid, floored above 12px on phones. */
function fitOptions(options: string[]): number {
  const longest = Math.max(1, ...options.map((option) => option.length));
  return Math.max(0.68, Math.min(1, Math.sqrt(48 / Math.max(48, longest))));
}

/** Long text answers shrink inside the panel rather than pushing the stage off screen. */
function fitAnswer(text: string): number {
  return Math.max(0.72, Math.min(1, Math.sqrt(100 / Math.max(100, text.length))));
}

function ViewerQuestion({ view }: { view: SessionView }) {
  const { storage } = useServices();
  const theme = view.open ? view.quiz?.themes[view.open.themeIndex] : null;
  const question = view.open ? theme?.questions[view.open.questionIndex] : null;
  if (!question) return null;
  const isChoice = question.type === "choice" || question.type === "multi";
  const answerFit = view.reveal && question.type === "text" ? fitAnswer(view.answerText) : 1;
  return (
    <section
      className="question-stage viewer-question"
      data-testid="viewer-question"
      style={
        {
          "--fit": fitFactor(question.text),
          "--options-fit": isChoice ? fitOptions(question.options) : 1,
          "--answer-fit": answerFit,
        } as CSSProperties
      }
    >
      <p className="eyebrow">
        {theme?.name} · {view.value}
      </p>
      <h1 className="question-text" data-testid="viewer-question-text">
        <RichText text={question.text} storage={storage} quizId={view.quizId} video="q" zoomable />
      </h1>

      {isChoice ? (
        <div className="options-grid" data-dense={question.options.length >= 5 ? "" : undefined}>
          {question.options.map((option, index) => {
            const correct =
              view.reveal &&
              (question.type === "multi"
                ? view.correctOptions?.includes(index) === true
                : view.correctOption === index);
            const picked =
              view.reveal &&
              (question.type === "multi"
                ? view.pickedOptions?.includes(index) === true
                : view.pickedOption === index);
            const state = correct
              ? "is-correct"
              : picked
                ? "is-wrong"
                : view.reveal
                  ? "is-dim"
                  : "";
            return (
              <div
                className={`option-card ${state}`.trim()}
                key={index}
                data-testid={`viewer-option-${index}`}
              >
                <span className="option-key" aria-hidden="true">
                  {LETTERS[index] ?? String(index + 1)}
                </span>
                <span className="option-text">
                  <RichText
                    text={option}
                    storage={storage}
                    quizId={view.quizId}
                    video={`o${index}`}
                  />
                </span>
                {state === "is-correct" || state === "is-wrong" ? (
                  // Icon only on the card; the word stays for screen readers so it never rests on colour.
                  <span className="option-verdict" data-testid={`viewer-option-verdict-${index}`}>
                    <Icon name={state === "is-correct" ? "check" : "x"} size={24} />
                    <span className="visually-hidden">
                      {state === "is-correct" ? VIEWER_TEXT.correct : VIEWER_TEXT.wrong}
                    </span>
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {view.reveal && question.type === "text" ? (
        <div className="answer-panel" data-testid="viewer-answer">
          <p className="eyebrow">{t("editor.answer")}</p>
          <p className="answer-text">
            <RichText
              text={view.answerText}
              storage={storage}
              quizId={view.quizId}
              video="a"
              zoomable
            />
          </p>
        </div>
      ) : null}
    </section>
  );
}

function ViewerResults({ view }: { view: SessionView }) {
  const ranked = view.teams.toSorted((a, b) => b.score - a.score);
  const top = ranked[0]?.score ?? 0;
  const winners = ranked.filter((team) => team.score === top);
  return (
    <section className="results-screen viewer-results" data-testid="viewer-results">
      {view.quiz ? <p className="eyebrow viewer-results-quiz">{view.quiz.title}</p> : null}
      <Eyebrow>{winners.length > 1 ? t("results.tie") : t("results.winner")}</Eyebrow>
      <h1 className="winner-name">
        {winners.length > 1
          ? winners.map((team) => team.name).join(t("results.and"))
          : winners[0]?.name}
      </h1>
      <p className="winner-score tabular">{top}</p>
      <ol className="standings-list" data-dense={ranked.length > DENSE_TEAMS ? "true" : undefined}>
        {ranked.map((team, index) => (
          <li key={team.id} className="standings-row">
            <span className="rank tabular">#{index + 1}</span>
            <TeamDot colorIndex={team.colorIndex} />
            <span className="standings-name">{team.name}</span>
            <span className="standings-score tabular">{team.score}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The projector's only chrome: a fullscreen toggle that fades away unless the
 * mouse is over the window or the button has keyboard focus.
 */
/** New user-visible projector copy, kept in one place for translation. */
const VIEWER_TEXT = {
  get correct() {
    return t("verdict.correct");
  },
  get wrong() {
    return t("question.wrong");
  },
  timerWaiting: (seconds: number) => t("viewer.waitingSeconds", { seconds }),
};

function StaleBanner() {
  return (
    <p className="viewer-stale" role="status" data-testid="viewer-stale">
      {t("display.reconnecting")}
    </p>
  );
}

function FullscreenControl() {
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    let active = true;
    const sync = (): void => {
      void isViewerFullscreen().then((value) => {
        if (active) setFullscreen(value);
      });
    };
    sync();
    const poll = globalThis.setInterval(sync, 2000);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      active = false;
      globalThis.clearInterval(poll);
      document.removeEventListener("fullscreenchange", sync);
    };
  }, []);

  return (
    <button
      type="button"
      className={`viewer-fullscreen ${fullscreen ? "is-fullscreen" : ""}`.trim()}
      onClick={() => void toggleViewerFullscreen()}
      aria-label={fullscreen ? t("viewer.exitFullscreen") : t("viewer.fullscreen")}
      title={fullscreen ? t("viewer.exitFullscreen") : t("viewer.fullscreen")}
      data-testid="viewer-fullscreen"
    >
      <Icon name={fullscreen ? "minimize" : "maximize"} size={20} />
    </button>
  );
}

/** The local projector: a read-only replica of the host window in this browser. */
export function Viewer({
  fallbackTheme,
  onConnect,
}: {
  fallbackTheme: "dark" | "light";
  /** Offered on the idle screen: join a remote room instead (connected mode). */
  onConnect?: () => void;
}) {
  const report = useRef<(slot: string, event: "blocked" | "failed" | "dismiss") => void>(
    () => undefined,
  );
  const view = useViewerSession(fallbackTheme, report);
  return <ViewerStage view={view} report={report} {...(onConnect ? { onConnect } : {})} />;
}

/**
 * Renders one `SessionView`, whatever transport produced it. `stale` keeps the last frame on
 * screen but says so: a lost connection is never shown as live.
 */
/** Browsers allow sound only after a gesture in this window. */
function SoundGate({ onEnable }: { onEnable: () => void }) {
  return (
    <div className="sound-gate">
      <button
        type="button"
        className="button button-primary"
        data-testid="enable-sound"
        onClick={onEnable}
      >
        <Icon name="volume" size={24} />
        <span>{t("video.enableSound")}</span>
      </button>
    </div>
  );
}

export function ViewerStage({
  view: incoming,
  report,
  stale = false,
  onConnect,
}: {
  /** Sends playback status to the host; absent in a room viewer, which has no video. */
  report?: RefObject<(slot: string, event: "blocked" | "failed" | "dismiss") => void>;
  view: SessionView | null;
  stale?: boolean;
  onConnect?: () => void;
}) {
  useLanguage();
  const view = useStagedView(incoming);
  const { storage } = useServices();
  const [sound, setSound] = useState(() => navigator.userActivation?.hasBeenActive ?? false);
  const gate = view?.hasVideo && !sound ? <SoundGate onEnable={() => setSound(true)} /> : null;
  const videoStage: VideoStage = {
    gate,
    cue: view?.stage === "question" ? (view.video ?? null) : null,
    muted: false,
    showsBig: true,
    register: () => undefined,
    ended: () => undefined,
    failed: (slot, blocked) => {
      if (blocked) setSound(false);
      report?.current(slot, blocked ? "blocked" : "failed");
    },
    dismiss: (slot) => report?.current(slot, "dismiss"),
  };
  const currentTeam = view
    ? (view.teams.find((team) => team.id === view.currentTeamId) ?? null)
    : null;
  const [, setTick] = useState(0);
  const timerWaiting = Boolean(
    view && !view.timerRunning && typeof view.timerStartsAt === "number" && view.timerDuration > 0,
  );
  const timerActive =
    timerWaiting ||
    Boolean(view?.timerRunning && view.timerEndsAt && view.timerEndsAt > Date.now());

  useEffect(() => {
    if (!timerActive) return undefined;
    const timer = globalThis.setInterval(() => setTick((value) => value + 1), 250);
    return () => globalThis.clearInterval(timer);
  }, [timerActive, view?.timerEndsAt, view?.timerStartsAt]);

  const timerRemaining = view
    ? Math.max(
        0,
        Math.min(
          view.timerRunning && view.timerEndsAt
            ? view.timerEndsAt - Date.now()
            : view.timerRemaining,
          view.timerDuration * 1000,
        ),
      )
    : 0;

  const waitSeconds = Math.max(1, Math.ceil(((view?.timerStartsAt ?? 0) - Date.now()) / 1000));
  // Last seconds of a running countdown: size and a ring, never colour alone.
  const timerUrgent = Boolean(view?.timerRunning) && timerRemaining > 0 && timerRemaining <= 5000;

  useEffect(() => {
    if (!view) return;
    applyAppearance(
      {
        themeMode: view.themeMode,
        backgroundColor: view.backgroundColor,
        accentColor: view.accentColor,
        focusColor: view.focusColor,
        panelOpacity: view.panelOpacity,
      },
      false,
    );
    document.documentElement.dataset.reducedMotion = view.reducedMotion ? "true" : "false";
    document.documentElement.style.setProperty("--presenter-scale", String(view.presenterScale));
  }, [
    view?.themeMode,
    view?.backgroundColor,
    view?.accentColor,
    view?.focusColor,
    view?.panelOpacity,
    view?.presenterScale,
    view?.reducedMotion,
  ]);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    applyBackgroundVars(null, 0);
    const name = view?.backgroundImage ?? "";
    if (!name) return undefined;
    void readBackgroundBlob(storage, name).then((blob) => {
      if (!active || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      applyBackgroundVars(objectUrl, view?.backgroundDim ?? 0.6);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      applyBackgroundVars(null, 0);
    };
  }, [storage, view?.backgroundImage, view?.backgroundDim]);

  if (!view || view.stage === "idle" || !view.quiz) {
    return (
      <main className="viewer viewer-idle" data-testid="viewer-root" aria-label={t("ui.projector")}>
        <FullscreenControl />
        {stale ? <StaleBanner /> : null}
        <div className="viewer-idle-body" data-testid="viewer-waiting">
          <h1 className="viewer-display">{t("viewer.waitingTitle")}</h1>
          <p className="hint">{t("viewer.waitingBody")}</p>
          {onConnect ? (
            <button
              type="button"
              className="button button-ghost"
              data-testid="viewer-connect-room"
              onClick={onConnect}
            >
              {t("viewer.connectRoom")}
            </button>
          ) : null}
        </div>
      </main>
    );
  }

  const isVerdict = view.stage === "verdict" && view.verdict !== null;

  return (
    <main
      className={`viewer ${isVerdict ? "viewer-verdict" : ""}`.trim()}
      data-testid="viewer-root"
      data-stage={view.stage}
      aria-label={t("ui.projector")}
    >
      <FullscreenControl />
      {stale ? <StaleBanner /> : null}
      {/* The big screen is in the top layer and renders the gate itself. */}
      {view.stage === "question" && view.video?.big ? null : gate}

      {view.stage === "board" ? (
        <header className="viewer-topbar">
          <span className="viewer-quiz">{view.quiz.title}</span>
          <span className="viewer-progress tabular">
            {view.answered.length} / {view.totalQuestions}
          </span>
        </header>
      ) : null}

      <div className="viewer-body" aria-live="polite">
        {view.stage === "question" ? (
          <VideoContext.Provider value={videoStage}>
            {/* Remounts per question, so nothing carries over. */}
            <ViewerQuestion
              key={`${view.sessionId}:${view.open?.themeIndex}:${view.open?.questionIndex}`}
              view={view}
            />
          </VideoContext.Provider>
        ) : null}
        {view.stage === "board" ? <ViewerBoard view={view} /> : null}
        {isVerdict && view.verdict ? <Verdict verdict={view.verdict} readOnly /> : null}
        {view.stage === "results" ? <ViewerResults view={view} /> : null}
      </div>

      {view.teams.length > 0 && view.stage !== "verdict" ? (
        <footer className={`viewer-footer ${view.stage === "results" ? "is-results" : ""}`.trim()}>
          {view.stage !== "results" ? (
            <div className="viewer-status-row">
              {view.stage === "question" && view.timerDuration > 0 ? (
                <span
                  className={`timer-chip viewer-timer tabular ${
                    timerRemaining <= 0 ? "is-finished" : ""
                  } ${timerWaiting ? "is-waiting" : ""} ${timerUrgent ? "is-urgent" : ""}`
                    .replace(/\s+/g, " ")
                    .trim()}
                  data-testid="viewer-timer"
                  role="timer"
                  aria-live="off"
                  data-timer-state={
                    timerWaiting
                      ? "waiting"
                      : timerUrgent
                        ? "urgent"
                        : timerRemaining <= 0
                          ? "done"
                          : "idle"
                  }
                >
                  <Icon name="timer" size={16} />
                  {clockLabel(timerRemaining)}
                  {timerWaiting ? <span>{VIEWER_TEXT.timerWaiting(waitSeconds)}</span> : null}
                </span>
              ) : null}
              <div className="turn-chip">
                <span className="turn-label">{t("board.turn")}</span>
                {currentTeam ? (
                  <>
                    <TeamDot colorIndex={currentTeam.colorIndex} />
                    <span className="turn-team">{currentTeam.name}</span>
                  </>
                ) : null}
              </div>
            </div>
          ) : null}
          <Scoreboard teams={view.teams} currentTeamId={view.currentTeamId} />
        </footer>
      ) : null}
    </main>
  );
}
