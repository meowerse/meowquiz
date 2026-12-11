import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { QUIZ_LIMITS } from "../../contracts/quiz";
import { Button, Card, Stepper, TeamDot } from "../components";
import { Icon } from "../icons";
import { t } from "../../i18n";

export function TeamSetup({
  quizTitle,
  teamCount,
  onBack,
  onStart,
}: {
  quizTitle: string;
  teamCount: number;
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
    <main className="app app-narrow">
      <header className="toolbar">
        <Button variant="ghost" icon="back" onClick={onBack}>
          {t("team.back")}
        </Button>
        <span className="toolbar-title">{quizTitle}</span>
      </header>

      <form ref={formRef} className="team-form" onSubmit={submit}>
        <h1 className="title">{t("menu.teams")}</h1>

        <Stepper
          label={t("team.count")}
          value={names.length}
          min={QUIZ_LIMITS.minTeams}
          max={QUIZ_LIMITS.maxTeams}
          onChange={resize}
        />

        <Card>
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
        </Card>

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
