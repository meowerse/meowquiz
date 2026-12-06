import type { GameSession } from "../../core/session";
import { Button, IconButton, Scoreboard, TeamDot } from "../components";

export function Board({
  session,
  onOpen,
  onUndo,
  onMenu,
  onOpenViewer,
  onSettings,
  onScores,
  onFullscreen,
}: {
  session: GameSession;
  onOpen: (themeIndex: number, questionIndex: number) => void;
  onUndo: () => void;
  onMenu: () => void;
  onOpenViewer: () => void;
  onSettings: () => void;
  onScores: () => void;
  onFullscreen: () => void;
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
          </button>
        );
      }),
    ),
  ];

  return (
    <main className="app board-screen">
      <header className="toolbar">
        <Button variant="ghost" icon="back" onClick={onMenu}>
          Меню
        </Button>
        <div className="toolbar-title-group">
          <span className="toolbar-title">{session.quiz.title}</span>
          <span className="hint tabular">
            {session.answeredCount} / {session.totalQuestions}
          </span>
        </div>
        <div className="toolbar-actions">
          {session.canUndo() ? (
            <Button variant="ghost" icon="undo" onClick={onUndo} data-testid="undo">
              Отменить
            </Button>
          ) : null}
          <IconButton name="users" label="Изменить счёт" onClick={onScores} />
          <IconButton name="monitor" label="Экран зрителей" onClick={onOpenViewer} />
          <IconButton name="maximize" label="Во весь экран" onClick={onFullscreen} />
          <IconButton name="settings" label="Настройки" onClick={onSettings} />
        </div>
      </header>

      <div
        className="board-grid"
        data-testid="board-grid"
        data-columns={themes.length}
        data-rows={rows}
      >
        {cells}
      </div>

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
    </main>
  );
}
