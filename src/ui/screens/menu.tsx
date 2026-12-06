import { useEffect, useRef, useState, type ChangeEvent } from "react";
import type { Settings, ThemeMode } from "../../core/settings";
import { importBackground } from "../../services/backgrounds";
import type { QuizSummary } from "../../services/library";
import { openDataFolder } from "../../services/shell";
import { Button, Card, Eyebrow, Field, IconButton, Notice, Stepper } from "../components";
import { useServices } from "../services-context";

export function SettingsDialog({
  open,
  settings,
  onChange,
  onClose,
}: {
  open: boolean;
  settings: Settings;
  onChange: (settings: Settings) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const { storage } = useServices();
  const [error, setError] = useState("");
  const themeOptions: { value: ThemeMode; label: string }[] = [
    { value: "auto", label: "Как в системе" },
    { value: "dark", label: "Тёмная" },
    { value: "light", label: "Светлая" },
  ];

  const onBackground = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const name = await importBackground(storage, file);
      setError("");
      onChange({ ...settings, backgroundImage: name });
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "Не удалось загрузить фон");
    }
  };

  const removeBackground = (): void => {
    const name = settings.backgroundImage;
    if (name) void storage.remove(`backgrounds/${name}`).catch(() => undefined);
    onChange({ ...settings, backgroundImage: "" });
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog ref={ref} className="dialog" aria-labelledby="settings-title" onCancel={onClose}>
      <form method="dialog" className="dialog-panel">
        <h2 id="settings-title" className="dialog-title">
          Настройки
        </h2>
        <fieldset className="radio-group">
          <legend className="field-label">Оформление</legend>
          {themeOptions.map((option) => (
            <label key={option.value} className="radio-row">
              <input
                type="radio"
                name="theme-mode"
                value={option.value}
                checked={settings.themeMode === option.value}
                onChange={() => onChange({ ...settings, themeMode: option.value })}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </fieldset>
        <label className="check-row">
          <input
            type="checkbox"
            checked={settings.reducedMotion}
            onChange={(event) => onChange({ ...settings, reducedMotion: event.target.checked })}
          />
          <span>Меньше движения</span>
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={settings.presenterFullscreen}
            onChange={(event) =>
              onChange({ ...settings, presenterFullscreen: event.target.checked })
            }
          />
          <span>Экран зрителей на весь экран</span>
        </label>

        <fieldset className="radio-group">
          <legend className="field-label">Фон сцены</legend>
          <div className="media-row">
            <Button variant="ghost" icon="image" onClick={() => backgroundInput.current?.click()}>
              Загрузить фон
            </Button>
            {settings.backgroundImage ? (
              <Button variant="danger" icon="trash" onClick={removeBackground}>
                Убрать
              </Button>
            ) : null}
          </div>
          <p className="field-hint" title={settings.backgroundImage}>
            {settings.backgroundImage ? "Фон загружен" : "Обычный фон без изображения"}
          </p>
          {settings.backgroundImage ? (
            <label className="field">
              <span className="field-label">
                Затемнение: {Math.round(settings.backgroundDim * 100)}%
              </span>
              <input
                type="range"
                min="0.5"
                max="0.85"
                step="0.01"
                value={settings.backgroundDim}
                onChange={(event) =>
                  onChange({ ...settings, backgroundDim: Number(event.target.value) })
                }
              />
            </label>
          ) : null}
          {error ? <p className="field-error">{error}</p> : null}
        </fieldset>

        <input
          ref={backgroundInput}
          type="file"
          accept="image/*"
          className="visually-hidden"
          data-testid="background-input"
          onChange={(event) => void onBackground(event)}
          tabIndex={-1}
          aria-hidden="true"
        />

        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => void openDataFolder()}>
            Папка данных
          </Button>
          <Button variant="primary" onClick={onClose}>
            Готово
          </Button>
        </div>
      </form>
    </dialog>
  );
}

export function Menu({
  quizzes,
  selectedId,
  onSelect,
  teamCount,
  onTeamCount,
  onStart,
  onEditor,
  onOpenViewer,
  resume,
  onResume,
  onSettings,
  onFullscreen,
}: {
  quizzes: QuizSummary[];
  selectedId: string;
  onSelect: (id: string) => void;
  teamCount: number;
  onTeamCount: (count: number) => void;
  onStart: () => void;
  onEditor: () => void;
  onOpenViewer: () => void;
  resume: { title: string; answered: number; total: number } | null;
  onResume: () => void;
  onSettings: () => void;
  onFullscreen: () => void;
}) {
  const selected = quizzes.find((quiz) => quiz.id === selectedId) ?? null;

  return (
    <main className="app">
      <a className="skip-link" href="#main">
        Перейти к содержимому
      </a>
      <header className="toolbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">MEOWQUIZ</span>
        </div>
        <div className="toolbar-actions">
          <IconButton name="maximize" label="Во весь экран" onClick={onFullscreen} />
          <IconButton name="monitor" label="Открыть экран зрителей" onClick={onOpenViewer} />
          <IconButton name="settings" label="Настройки" onClick={onSettings} />
        </div>
      </header>

      <div className="menu-grid" id="main">
        <section className="menu-left">
          <Eyebrow>Викторина для 2–5 команд</Eyebrow>
          <h1 className="display">Викторина для своих</h1>
          <p className="lead muted">
            Один ведущий, большой экран и знакомая механика: выбирайте тему и стоимость, отвечайте и
            забирайте очки.
          </p>

          {resume ? (
            <Card tone="accent" className="resume-card">
              <Eyebrow>Незаконченная игра</Eyebrow>
              <p className="resume-title">{resume.title}</p>
              <p className="hint">
                Отвечено {resume.answered} из {resume.total}
              </p>
              <Button variant="primary" icon="play" onClick={onResume}>
                Продолжить
              </Button>
            </Card>
          ) : null}

          <p className="hint">
            Откройте экран зрителей на втором мониторе — он покажет поле, вопрос и итоги, но никогда
            не раскроет ответ раньше ведущего.
          </p>
        </section>

        <Card className="launch-card">
          <Eyebrow>Запуск игры</Eyebrow>
          <Field label="Набор вопросов">
            <select
              className="input"
              value={selectedId}
              onChange={(event) => onSelect(event.target.value)}
              data-testid="quiz-select"
            >
              {quizzes.length === 0 ? <option value="">Нет наборов</option> : null}
              {quizzes.map((quiz) => (
                <option key={quiz.id} value={quiz.id}>
                  {quiz.title}
                  {quiz.playable ? "" : " · черновик"}
                </option>
              ))}
            </select>
          </Field>
          <p className="hint">
            {selected ? selected.summary : "Создайте первый набор в редакторе"}
          </p>

          <div className="launch-row">
            <span className="field-label">Команд</span>
            <Stepper
              value={teamCount}
              min={2}
              max={5}
              onChange={onTeamCount}
              label="Количество команд"
            />
          </div>

          <Button
            variant="primary"
            icon="play"
            onClick={onStart}
            disabled={!selected?.playable}
            data-testid="start-game"
          >
            Начать игру
          </Button>
          <Button variant="secondary" icon="settings" onClick={onEditor} data-testid="open-editor">
            Редактор наборов
          </Button>
          <Button variant="ghost" icon="monitor" onClick={onOpenViewer}>
            Открыть экран зрителей
          </Button>
          {selected && !selected.playable ? (
            <Notice
              inline
              tone="danger"
              message="В наборе есть незаполненные вопросы — откройте редактор и завершите его."
            />
          ) : null}
        </Card>
      </div>

      <footer className="app-footer">
        <span className="hint">
          alxnko.dev ·{" "}
          <a href="https://alxnko.dev" target="_blank" rel="noreferrer">
            сайт (откроется в новой вкладке)
          </a>
        </span>
      </footer>
    </main>
  );
}
