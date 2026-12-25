import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { QUIZ_LIMITS } from "../../contracts/quiz";
import { Button, Stepper, TeamDot } from "../components";
import { Icon } from "../icons";
import { t } from "../../i18n";

export function TeamSetup({
  quizTitle,
  teamCount,
  quizLook,
  onBack,
  onStart,
}: {
  quizTitle: string;
  teamCount: number;
  /** Present only when the quiz has its own look; changes the saved setting at once. */
  quizLook?: { on: boolean; onChange: (on: boolean) => void };
  onBack: () => void;
  onStart: (names: string[]) => void;
}) {
  const [names, setNames] = useState<string[]>(() => Array.from({ length: teamCount }, () => ""));
  const formRef = useRef<HTMLFormElement>(null);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    onStart(names);
  };

  const resize = (count: number): void => {
    setNames((current) => Array.from({ length: count }, (_, index) => current[index] ?? ""));
  };

  const update = (index: number, value: string): void => {
    setNames((current) => current.map((name, position) => (position === index ? value : name)));
  };

  const onEnter = (event: KeyboardEvent<HTMLInputElement>, index: number): void => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const next = inputs.current[index + 1];
    if (next) next.focus();
    else formRef.current?.requestSubmit();
  };

  return (
    <main className="app app-narrow team-setup">
      <header className="toolbar">
        <Button variant="ghost" icon="back" onClick={onBack}>
          {t("team.back")}
        </Button>
        <span className="toolbar-title">{quizTitle}</span>
      </header>

      <form ref={formRef} className="team-form" onSubmit={submit}>
        <div className="team-heading">
          <h1 className="title">{t("menu.teams")}</h1>

          <Stepper
            label={t("team.count")}
            value={names.length}
            min={QUIZ_LIMITS.minTeams}
            max={QUIZ_LIMITS.maxTeams}
            onChange={resize}
          />
        </div>
        <div className="team-roster">
          {names.map((name, index) => (
            <label className="team-row" key={index}>
              <TeamDot colorIndex={index} />
              <input
                className="input"
                value={name}
                autoFocus={index === 0}
                ref={(element) => {
                  inputs.current[index] = element;
                }}
                placeholder={t("team.default", { index: index + 1 })}
                aria-label={t("team.default", { index: index + 1 })}
                onChange={(event) => update(index, event.target.value)}
                onKeyDown={(event) => onEnter(event, index)}
                data-testid={`team-name-${index}`}
              />
            </label>
          ))}
        </div>

        {quizLook ? (
          <button
            type="button"
            role="switch"
            aria-checked={quizLook.on}
            className={`switch-row ${quizLook.on ? "is-on" : ""}`.trim()}
            onClick={() => quizLook.onChange(!quizLook.on)}
            data-testid="team-quiz-look"
          >
            <span className="switch-copy">
              <span className="switch-label">{t("look.useQuizLook")}</span>
            </span>
            <span className="switch-track" aria-hidden="true">
              <span className="switch-thumb" />
            </span>
          </button>
        ) : null}

        <div className="form-actions">
          <button type="submit" className="button button-primary" data-testid="start-quiz">
            <Icon name="play" size={18} />
            <span>{t("team.start")}</span>
          </button>
        </div>
      </form>
    </main>
  );
}
