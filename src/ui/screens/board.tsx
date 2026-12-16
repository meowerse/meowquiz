import { memo, useCallback, useLayoutEffect, useRef } from "react";
import type { GameSession } from "../../core/session";
import {
  Button,
  DENSE_TEAMS,
  IconButton,
  PresenterButton,
  Scoreboard,
  TeamDot,
} from "../components";
import { Icon } from "../icons";
import { t } from "../../i18n";
import { useLanguage } from "../../i18n/react";
import { useStageFocus } from "../motion";
import { deviceEntryLabel } from "../device-entry";

/** New user-visible copy, kept in one place for translation. */
const BOARD_TEXT = {
  get undo() {
    return t("board.undoAnswer");
  },
};

const BoardGrid = memo(function BoardGrid({
  themes,
  answered,
  onOpen,
}: {
  themes: GameSession["quiz"]["themes"];
  answered: string;
  onOpen: (themeIndex: number, questionIndex: number) => void;
}) {
  useLanguage();
  const answeredSet = new Set(answered ? answered.split("|") : []);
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
        const isAnswered = answeredSet.has(`${themeIndex}:${questionIndex}`);
        return (
          <button
            type="button"
            key={key}
            className={`board-tile ${isAnswered ? "is-answered" : ""}`.trim()}
            disabled={isAnswered}
            onClick={() => onOpen(themeIndex, questionIndex)}
            data-testid={`tile-${themeIndex}-${questionIndex}`}
            data-tile={`${themeIndex}-${questionIndex}`}
            aria-label={t("board.tileLabel", {
              name: theme.name,
              questionIndex: (questionIndex + 1) * 100,
            })}
          >
            <span className="board-value tabular">{(questionIndex + 1) * 100}</span>
            {isAnswered ? (
              <span className="board-done">
                <Icon name="check" size={18} />
              </span>
            ) : null}
          </button>
        );
      }),
    ),
  ];

  return (
    <div
      className="board-grid"
      data-testid="board-grid"
      data-columns={themes.length}
      data-rows={rows}
    >
      {cells}
    </div>
  );
});

export function Board({
  session,
  onOpen,
  onUndo,
  onMenu,
  onOpenViewer,
  onSettings,
  onScores,
  onTeams,
  onFullscreen,
  viewerConnected = false,
  presenter = false,
  onPresenter,
  onSetTurn,
  onAdjustScore,
}: {
  session: GameSession;
  onOpen: (themeIndex: number, questionIndex: number) => void;
  onUndo: () => void;
  onMenu: () => void;
  onOpenViewer: () => void;
  onSettings: () => void;
  onScores: () => void;
  onTeams: () => void;
  onFullscreen: () => void;
  viewerConnected?: boolean;
  presenter?: boolean;
  onPresenter: () => void;
  onSetTurn?: (teamId: string) => void;
  onAdjustScore?: (teamId: string, delta: number) => void;
}) {
  useStageFocus();
  const themes = session.quiz.themes;
  const activeTeams = session.activeTeams;
  const dense = activeTeams.length > DENSE_TEAMS;
  const onOpenRef = useRef(onOpen);
  useLayoutEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);
  const open = useCallback((themeIndex: number, questionIndex: number): void => {
    onOpenRef.current(themeIndex, questionIndex);
  }, []);
  const answered = [...session.answered].toSorted().join("|");

  return (
    <main className="app board-screen">
      {presenter ? (
        <header className="toolbar">
          <div className="toolbar-actions">
            <PresenterButton active onToggle={onPresenter} />
          </div>
        </header>
      ) : (
        <header className="toolbar">
          <Button variant="ghost" icon="back" onClick={onMenu}>
            {t("board.menu")}
          </Button>
          <div className="toolbar-title-group">
            <span className="toolbar-title">{session.quiz.title}</span>
            <span className="board-progress hint tabular">
              <progress
                className="resume-progress"
                value={session.answeredCount}
                max={Math.max(session.totalQuestions, 1)}
                aria-label={t("menu.progress", {
                  answered: session.answeredCount,
                  total: session.totalQuestions,
                })}
              />
              <span aria-hidden="true">
                {session.answeredCount} / {session.totalQuestions}
              </span>
            </span>
            {viewerConnected ? (
              <span className="viewer-status is-live" data-testid="viewer-status">
                <span className="live-dot" aria-hidden="true" />
                {t("board.projectorLive")}
              </span>
            ) : null}
          </div>
          <div className="toolbar-actions">
            <Button
              variant="ghost"
              icon="undo"
              onClick={onUndo}
              disabled={!session.canUndo()}
              data-testid="undo"
            >
              {BOARD_TEXT.undo}
            </Button>
            <IconButton name="pencil" label={t("board.editScores")} onClick={onScores} />
            <IconButton name="users" label={t("board.teams")} onClick={onTeams} />
            <IconButton name="monitor" label={deviceEntryLabel()} onClick={onOpenViewer} />
            <IconButton name="maximize" label={t("ui.fullscreen")} onClick={onFullscreen} />
            <IconButton name="settings" label={t("ui.settings")} onClick={onSettings} />
            <PresenterButton active={false} onToggle={onPresenter} />
          </div>
        </header>
      )}

      <BoardGrid themes={themes} answered={answered} onOpen={open} />

      {viewerConnected ? (
        <aside
          className="host-rail"
          data-testid="host-rail"
          data-dense={dense ? "true" : undefined}
          aria-label={t("board.turnAndScoreLong")}
        >
          <span className="host-rail-label">
            {dense ? t("board.denseHint") : t("board.turnAndScore")}
          </span>
          {activeTeams.map((team) => (
            <div
              key={team.id}
              className={`host-team ${team.id === session.currentTeamId ? "is-active" : ""}`.trim()}
            >
              <button
                type="button"
                className="host-team-pick"
                onClick={() => onSetTurn?.(team.id)}
                aria-pressed={team.id === session.currentTeamId}
                aria-label={t("board.passTurn", { name: team.name })}
              >
                <TeamDot colorIndex={team.colorIndex} />
                <span className="host-team-name">{team.name}</span>
              </button>
              {/* Outside the button: its label must hold all the button's visible text (WCAG 2.5.3). */}
              <span className="host-team-score tabular" aria-live="polite" aria-atomic="true">
                <span className="visually-hidden">
                  {t("score.teamLabel", { name: team.name })}{" "}
                </span>
                {team.score}
              </span>
              {onAdjustScore && !dense ? (
                <span className="host-team-tools">
                  <button
                    type="button"
                    className="mini-button"
                    onClick={() => onAdjustScore(team.id, -100)}
                    aria-label={t("board.minus100", { name: team.name })}
                  >
                    −100
                  </button>
                  <button
                    type="button"
                    className="mini-button"
                    onClick={() => onAdjustScore(team.id, 100)}
                    aria-label={t("board.plus100", { name: team.name })}
                  >
                    +100
                  </button>
                </span>
              ) : null}
            </div>
          ))}
        </aside>
      ) : null}

      {viewerConnected ? null : (
        <footer className="board-footer">
          <div className="turn-chip">
            <span className="turn-label">{t("board.turn")}</span>
            {session.currentTeam ? (
              <>
                <TeamDot colorIndex={session.currentTeam.colorIndex} />
                <span className="turn-team">{session.currentTeam.name}</span>
              </>
            ) : null}
          </div>
          <Scoreboard teams={activeTeams} currentTeamId={session.currentTeamId} />
        </footer>
      )}
    </main>
  );
}
