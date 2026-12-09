import type { GameSession } from "../../core/session";
import { Button, Eyebrow, PresenterButton } from "../components";
import { Icon } from "../icons";
import { t } from "../../i18n";
import { deviceEntryLabel } from "../device-entry";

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
  presenter = false,
  onPresenter,
}: {
  session: GameSession;
  onRestart: () => void;
  onMenu: () => void;
  onOpenViewer: () => void;
  onScores: () => void;
  presenter?: boolean;
  onPresenter: () => void;
}) {
  const rows = standings(session);
  const topScore = rows[0]?.team.score ?? 0;
  const winners = rows.filter((row) => row.team.score === topScore).map((row) => row.team);

  return (
    <main className="app results-screen" data-testid="results">
      {presenter ? (
        <header className="toolbar">
          <div className="toolbar-actions">
            <PresenterButton active onToggle={onPresenter} />
          </div>
        </header>
      ) : (
        <header className="toolbar">
          <span className="toolbar-title">{session.quiz.title}</span>
          <div className="toolbar-actions">
            <Button variant="ghost" icon="users" onClick={onScores}>
              {t("board.editScores")}
            </Button>
            <Button variant="ghost" icon="monitor" onClick={onOpenViewer}>
              {deviceEntryLabel()}
            </Button>
            <PresenterButton active={false} onToggle={onPresenter} />
          </div>
        </header>
      )}

      <section className="winner-block">
        <div className="winner-icon" aria-hidden="true">
          <Icon name="trophy" size={40} />
        </div>
        <Eyebrow>{winners.length > 1 ? t("results.tie") : t("results.winner")}</Eyebrow>
        <h1 className="winner-name">
          {winners.length > 1
            ? winners.map((team) => team.name).join(t("results.and"))
            : winners[0]?.name}
        </h1>
        <p className="winner-score tabular">{topScore}</p>
      </section>

      <section className="standings" aria-label={t("results.finalStandings")}>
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
          {t("results.mainMenu")}
        </Button>
        <Button variant="primary" icon="play" onClick={onRestart} data-testid="play-again">
          {t("results.playAgain")}
        </Button>
      </div>
    </main>
  );
}
