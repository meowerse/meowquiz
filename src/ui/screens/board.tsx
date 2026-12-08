import type { GameSession } from "../../core/session";
import { Button, IconButton, PresenterButton, Scoreboard, TeamDot } from "../components";
import { Icon } from "../icons";

/** New user-visible copy, kept in one place for translation. */
const BOARD_TEXT = { undo: "Отменить ответ" };

export function Board({
  session,
  onOpen,
  onUndo,
  onMenu,
  onOpenViewer,
  onSettings,
  onScores,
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
  onFullscreen: () => void;
  viewerConnected?: boolean;
  presenter?: boolean;
  onPresenter: () => void;
  onSetTurn?: (teamIndex: number) => void;
  onAdjustScore?: (teamIndex: number, delta: number) => void;
}) {
  const themes = session.quiz.themes;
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
        const answered = session.isAnswered(themeIndex, questionIndex);
        return (
          <button
            type="button"
            key={key}
            className={`board-tile ${answered ? "is-answered" : ""}`.trim()}
            disabled={answered}
            onClick={() => onOpen(themeIndex, questionIndex)}
            data-testid={`tile-${themeIndex}-${questionIndex}`}
            aria-label={`${theme.name}, вопрос за ${(questionIndex + 1) * 100}`}
          >
            <span className="board-value tabular">{(questionIndex + 1) * 100}</span>
            {answered ? (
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
            Меню
          </Button>
          <div className="toolbar-title-group">
            <span className="toolbar-title">{session.quiz.title}</span>
            <span className="hint tabular">
              {session.answeredCount} / {session.totalQuestions}
            </span>
            {viewerConnected ? (
              <span className="viewer-status is-live" data-testid="viewer-status">
                <span className="live-dot" aria-hidden="true" />
                Проектор подключён
              </span>
            ) : null}
          </div>
          <div className="toolbar-actions">
            {session.canUndo() ? (
              <Button variant="ghost" icon="undo" onClick={onUndo} data-testid="undo">
                {BOARD_TEXT.undo}
              </Button>
            ) : null}
            <IconButton name="users" label="Изменить счёт" onClick={onScores} />
            <IconButton name="monitor" label="Проектор" onClick={onOpenViewer} />
            <IconButton name="maximize" label="Во весь экран" onClick={onFullscreen} />
            <IconButton name="settings" label="Настройки" onClick={onSettings} />
            <PresenterButton active={false} onToggle={onPresenter} />
          </div>
        </header>
      )}

      <div
        className="board-grid"
        data-testid="board-grid"
        data-columns={themes.length}
        data-rows={rows}
      >
        {cells}
      </div>

      {viewerConnected ? (
        <aside className="host-rail" data-testid="host-rail" aria-label="Ход и счёт команд">
          <span className="host-rail-label">Ход и счёт</span>
          {session.teams.map((team, index) => (
            <div
              key={`${team.name}-${index}`}
              className={`host-team ${index === session.currentTeamIndex ? "is-active" : ""}`.trim()}
            >
              <button
                type="button"
                className="host-team-pick"
                onClick={() => onSetTurn?.(index)}
                aria-pressed={index === session.currentTeamIndex}
                aria-label={`Передать ход: ${team.name}`}
              >
                <TeamDot colorIndex={team.colorIndex} />
                <span className="host-team-name">{team.name}</span>
                <span className="host-team-score tabular">{team.score}</span>
              </button>
              {onAdjustScore ? (
                <span className="host-team-tools">
                  <button
                    type="button"
                    className="mini-button"
                    onClick={() => onAdjustScore(index, -100)}
                    aria-label={`Снять 100 у ${team.name}`}
                  >
                    −100
                  </button>
                  <button
                    type="button"
                    className="mini-button"
                    onClick={() => onAdjustScore(index, 100)}
                    aria-label={`Добавить 100: ${team.name}`}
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
            <span className="turn-label">Ход</span>
            {session.currentTeam ? (
              <>
                <TeamDot colorIndex={session.currentTeam.colorIndex} />
                <span className="turn-team">{session.currentTeam.name}</span>
              </>
            ) : null}
          </div>
          <Scoreboard teams={session.teams} currentIndex={session.currentTeamIndex} />
        </footer>
      )}
    </main>
  );
}
