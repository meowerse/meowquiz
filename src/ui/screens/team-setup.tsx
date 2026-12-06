import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button, Card, Eyebrow, TeamDot } from "../components";
import { Icon } from "../icons";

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
          Меню
        </Button>
        <span className="toolbar-title">{quizTitle}</span>
      </header>

      <form ref={formRef} className="team-form" onSubmit={submit}>
        <Eyebrow>Шаг 2 из 2</Eyebrow>
        <h1 className="title">Команды</h1>
        <p className="muted">Введите названия — одинаковые имена автоматически различаются.</p>

        <Card>
          {names.map((name, index) => (
            <label className="team-row" key={index}>
              <TeamDot colorIndex={index} />
              <span className="team-row-label">Команда {index + 1}</span>
              <input
                className="input"
                value={name}
                autoFocus={index === 0}
                ref={(element) => {
                  inputs.current[index] = element;
                }}
                placeholder={`Команда ${index + 1}`}
                onChange={(event) => update(index, event.target.value)}
                onKeyDown={(event) => onEnter(event, index)}
                data-testid={`team-name-${index}`}
              />
            </label>
          ))}
        </Card>

        <div className="form-actions">
          <span className="hint">Имена можно оставить пустыми — подставим «Команда N».</span>
          <button type="submit" className="button button-primary" data-testid="start-quiz">
            <Icon name="play" size={18} />
            <span>Начать викторину</span>
          </button>
        </div>
      </form>
    </main>
  );
}
