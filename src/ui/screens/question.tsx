import type { GameSession } from "../../core/session";
import { Button, IconButton, RichText, Scoreboard } from "../components";
import { useServices } from "../services-context";

const LETTERS = ["A", "B", "C", "D", "E", "F"];

export function Question({
  session,
  onReveal,
  onPick,
  onResolve,
  onCancel,
  onOpenViewer,
}: {
  session: GameSession;
  onReveal: () => void;
  onPick: (index: number) => void;
  onResolve: (correct: boolean) => void;
  onCancel: () => void;
  onOpenViewer: () => void;
}) {
  const { storage } = useServices();
  const { quiz } = session;
  const question = session.currentQuestion;
  if (!question) return null;
  const choice = question.type === "choice" ? question : null;
  const value = session.currentValue();

  return (
    <main className="app question-screen">
      <header className="toolbar">
        <Button variant="ghost" icon="back" onClick={onCancel}>
          К полю
        </Button>
        <div className="toolbar-title-group">
          <span className="hint">
            {session.currentThemeName} · <span className="tabular">{value} б.</span>
          </span>
        </div>
        <div className="toolbar-actions">
          {session.currentTeam ? (
            <span className="turn-chip turn-chip-inline">{session.currentTeam.name}</span>
          ) : null}
          <IconButton name="monitor" label="Экран зрителей" onClick={onOpenViewer} />
        </div>
      </header>

      <section className="question-stage" data-testid="question-stage">
        <p className="eyebrow">Вопрос за {value}</p>
        <h1 className="question-text">
          <RichText text={question.text} storage={storage} quizId={quiz.id} />
        </h1>

        {choice ? (
          <div className="options-grid">
            {choice.options.map((option, index) => {
              const state = session.reveal
                ? index === choice.correctIndex
                  ? "is-correct"
                  : index === session.pickedOption
                    ? "is-wrong"
                    : "is-dim"
                : index === session.pickedOption
                  ? "is-picked"
                  : "";
              return (
                <button
                  type="button"
                  key={index}
                  className={`option-card ${state}`.trim()}
                  disabled={session.reveal}
                  onClick={() => onPick(index)}
                  data-testid={`option-${index}`}
                >
                  <span className="option-key" aria-hidden="true">
                    {LETTERS[index] ?? String(index + 1)}
                  </span>
                  <span className="option-text">
                    <RichText text={option} storage={storage} quizId={quiz.id} />
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {session.reveal ? (
          <div className="answer-panel" data-testid="answer-panel">
            <p className="eyebrow">Правильный ответ</p>
            <p className="answer-text">
              {question.type === "text" ? (
                <RichText text={question.answer} storage={storage} quizId={quiz.id} />
              ) : (
                <>
                  {LETTERS[question.correctIndex] ?? ""}.{" "}
                  <RichText
                    text={question.options[question.correctIndex] ?? ""}
                    storage={storage}
                    quizId={quiz.id}
                  />
                </>
              )}
            </p>
          </div>
        ) : (
          <div className="question-actions">
            <Button variant="primary" icon="eye" onClick={onReveal} data-testid="reveal-answer">
              Показать ответ
            </Button>
            <span className="hint">Ответ появится на экране зрителей только после этого шага.</span>
          </div>
        )}

        {session.reveal ? (
          <div className="verdict-row">
            <Button
              variant="success"
              icon="check"
              onClick={() => onResolve(true)}
              data-testid="verdict-correct"
            >
              Верно +{value}
            </Button>
            <Button
              variant="danger"
              icon="x"
              onClick={() => onResolve(false)}
              data-testid="verdict-wrong"
            >
              Неверно
            </Button>
          </div>
        ) : null}
      </section>

      <Scoreboard teams={session.teams} currentIndex={session.currentTeamIndex} />
    </main>
  );
}
