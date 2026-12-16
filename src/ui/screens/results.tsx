import type { GameSession } from "../../core/session";
import { Button, DENSE_TEAMS, Eyebrow, PresenterButton, TeamDot } from "../components";
import { Icon } from "../icons";
import { t } from "../../i18n";
import { deviceEntryLabel } from "../device-entry";
import { useStageFocus } from "../motion";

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
  onTeams,
  presenter = false,
  onPresenter,
}: {
  session: GameSession;
  onRestart: () => void;
  onMenu: () => void;
  onOpenViewer: () => void;
  onScores: () => void;
  onTeams: () => void;
  presenter?: boolean;
  onPresenter: () => void;
}) {
  useStageFocus("main.results-screen");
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
            <Button variant="ghost" icon="pencil" onClick={onScores}>
              {t("board.editScores")}
            </Button>
            <Button variant="ghost" icon="users" onClick={onTeams}>
              {t("board.teams")}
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
        <ol className="standings-list" data-dense={rows.length > DENSE_TEAMS ? "true" : undefined}>
          {rows.map(({ team, rank }) => (
            <li key={team.id} className="standings-row" data-winner={rank === 1 || undefined}>
              <span className="rank tabular">#{rank}</span>
              <TeamDot colorIndex={team.colorIndex} />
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
