import type { GameSession } from "../../core/session";
import { Button, Eyebrow, Scoreboard } from "../components";
import { Icon } from "../icons";

function standings(session: GameSession): { team: GameSession["teams"][number]; rank: number }[] {
  let previousScore: number | null = null;
  let previousRank = 0;
  return session.rankedTeams().map((team, index) => {
    const rank = previousScore === team.score ? previousRank : index + 1;
    previousScore = team.score;
    previousRank = rank;
    return { team, rank };
  });
}

export function Results({
  session,
  onRestart,
  onMenu,
  onOpenViewer,
  onScores,
}: {
  session: GameSession;
  onRestart: () => void;
  onMenu: () => void;
  onOpenViewer: () => void;
  onScores: () => void;
}) {
  const rows = standings(session);
  const topScore = rows[0]?.team.score ?? 0;
  const winners = rows.filter((row) => row.team.score === topScore).map((row) => row.team);

  return (
    <main className="app results-screen" data-testid="results">
      <header className="toolbar">
        <span className="toolbar-title">{session.quiz.title}</span>
        <div className="toolbar-actions">
          <Button variant="ghost" icon="users" onClick={onScores}>
            Изменить счёт
          </Button>
          <Button variant="ghost" icon="monitor" onClick={onOpenViewer}>
            Экран зрителей
          </Button>
        </div>
      </header>

      <section className="winner-block">
        <div className="winner-icon" aria-hidden="true">
          <Icon name="trophy" size={40} />
        </div>
        <Eyebrow>{winners.length > 1 ? "Ничья" : "Победитель"}</Eyebrow>
        <h1 className="winner-name">
          {winners.length > 1 ? winners.map((team) => team.name).join(" и ") : winners[0]?.name}
        </h1>
        <p className="winner-score tabular">{topScore}</p>
      </section>

      <Scoreboard teams={session.teams} />

      <section className="standings" aria-label="Итоговое положение">
        <Eyebrow>Итоги игры</Eyebrow>
        <ol className="standings-list">
          {rows.map(({ team, rank }) => (
            <li key={team.name} className="standings-row">
              <span className="rank tabular">#{rank}</span>
              <span
                className={`team-dot team-dot-${(team.colorIndex % 5) + 1}`}
                aria-hidden="true"
              />
              <span className="standings-name">{team.name}</span>
              <span className="standings-score tabular">{team.score}</span>
            </li>
          ))}
        </ol>
      </section>

      <div className="results-actions">
        <Button variant="secondary" icon="back" onClick={onMenu}>
          Главное меню
        </Button>
        <Button variant="primary" icon="play" onClick={onRestart} data-testid="play-again">
          Сыграть ещё раз
        </Button>
      </div>
    </main>
  );
}
