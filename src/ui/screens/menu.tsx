import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { defaultBase } from "../../core/palette";
import { DEFAULT_SETTINGS, type Settings, type ThemeMode } from "../../core/settings";
import { importBackground } from "../../services/backgrounds";
import type { QuizSummary } from "../../services/library";
import { openDataFolder } from "../../services/shell";
import { Button, Card, ConfirmDialog, Field, IconButton, Notice, Stepper } from "../components";
import { useServices } from "../services-context";

export function SettingsDialog({
  open,
  settings,
  theme,
  onChange,
  onClose,
}: {
  open: boolean;
  settings: Settings;
  theme: "dark" | "light";
  onChange: (settings: Settings) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const { storage } = useServices();
  const [error, setError] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const themeOptions: { value: ThemeMode; label: string }[] = [
    { value: "auto", label: "Система" },
    { value: "dark", label: "Тёмная" },
    { value: "light", label: "Светлая" },
  ];
  const base = defaultBase(theme);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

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

  const resetSettings = (): void => {
    if (settings.backgroundImage) {
      void storage.remove(`backgrounds/${settings.backgroundImage}`).catch(() => undefined);
    }
    onChange({ ...DEFAULT_SETTINGS, lastQuizId: settings.lastQuizId });
    setResetOpen(false);
  };

  return (
    <>
      <dialog ref={ref} className="dialog" aria-labelledby="settings-title" onCancel={onClose}>
        <form method="dialog" className="dialog-panel">
          <h2 id="settings-title" className="dialog-title">
            Настройки
          </h2>
          <fieldset className="radio-group">
            <legend className="field-label">Тема</legend>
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
            <span>Проектор на весь экран</span>
          </label>

          <fieldset className="color-grid">
            <legend className="field-label">Цвета</legend>
            {[
              {
                key: "accentColor" as const,
                label: "Акцент",
                fallback: base.accent,
                testId: "accent-color",
              },
              {
                key: "backgroundColor" as const,
                label: "Фон",
                fallback: base.bg,
                testId: "background-color",
              },
              {
                key: "focusColor" as const,
                label: "Фокус",
                fallback: base.focus,
                testId: "focus-color",
              },
            ].map((field) => (
              <label className="color-field" key={field.key}>
                <span>{field.label}</span>
                <span className="color-control">
                  <input
                    type="color"
                    className="color-input"
                    data-testid={field.testId}
                    value={settings[field.key] || field.fallback}
                    onChange={(event) => onChange({ ...settings, [field.key]: event.target.value })}
                  />
                  {settings[field.key] ? (
                    <button
                      type="button"
                      className="color-reset"
                      onClick={() => onChange({ ...settings, [field.key]: "" })}
                    >
                      Авто
                    </button>
                  ) : null}
                </span>
              </label>
            ))}
          </fieldset>

          <div className="field">
            <span className="field-label">Картинка</span>
            <div className="media-row">
              <Button variant="ghost" icon="image" onClick={() => backgroundInput.current?.click()}>
                Загрузить
              </Button>
              {settings.backgroundImage ? (
                <Button variant="danger" icon="trash" onClick={removeBackground}>
                  Убрать
                </Button>
              ) : null}
            </div>
            {settings.backgroundImage ? (
              <label className="field">
                <span className="field-hint">
                  Затемнение {Math.round(settings.backgroundDim * 100)}%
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
          </div>

          <input
            ref={backgroundInput}
            type="file"
            accept=".png,.jpg,.jpeg,.webp,.bmp"
            className="visually-hidden"
            data-testid="background-input"
            onChange={(event) => void onBackground(event)}
            tabIndex={-1}
            aria-hidden="true"
          />

          <div className="dialog-actions">
            <Button
              variant="ghost"
              icon="trash"
              className="dialog-reset"
              onClick={() => setResetOpen(true)}
            >
              Сбросить
            </Button>
            <Button variant="ghost" onClick={() => void openDataFolder()}>
              Папка данных
            </Button>
            <Button variant="primary" onClick={onClose}>
              Готово
            </Button>
          </div>
        </form>
      </dialog>
      <ConfirmDialog
        open={resetOpen}
        title="Сбросить настройки?"
        message="Тема, цвета, фон и число команд вернутся к значениям по умолчанию."
        confirmLabel="Сбросить"
        onConfirm={resetSettings}
        onCancel={() => setResetOpen(false)}
      />
    </>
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
    <main className="app app-menu">
      <a className="skip-link" href="#main">
        Перейти к содержимому
      </a>
      <header className="toolbar">
        <div className="toolbar-actions">
          <IconButton name="maximize" label="Во весь экран" onClick={onFullscreen} />
          <IconButton name="monitor" label="Проектор" onClick={onOpenViewer} />
          <IconButton name="settings" label="Настройки" onClick={onSettings} />
        </div>
      </header>

      <section className="menu-panel" id="main">
        <h1 className="title">Игра</h1>

        <Card className="launch-card">
          {resume ? (
            <section className="resume-block" aria-labelledby="resume-heading">
              <div className="resume-info">
                <div className="resume-head">
                  <span className="eyebrow" id="resume-heading">
                    Незавершённая игра
                  </span>
                  <span className="value-chip tabular">
                    {resume.answered} / {resume.total}
                  </span>
                </div>
                <p className="resume-title">{resume.title}</p>
                <progress
                  className="resume-progress"
                  value={resume.answered}
                  max={Math.max(resume.total, 1)}
                  aria-label={`Пройдено ${resume.answered} из ${resume.total}`}
                />
              </div>
              <Button variant="primary" icon="play" onClick={onResume}>
                Продолжить
              </Button>
            </section>
          ) : null}

          {resume ? <div className="card-divider" role="separator" /> : null}

          <section className="launch-section" aria-labelledby="new-game-heading">
            {resume ? (
              <p className="eyebrow" id="new-game-heading">
                Новая игра
              </p>
            ) : null}
            <Field label="Набор">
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
            <p className="hint">{selected ? selected.summary : "Создайте набор в редакторе"}</p>

            <div className="launch-row">
              <span className="field-label">Команды</span>
              <Stepper value={teamCount} min={2} max={5} onChange={onTeamCount} label="Команды" />
            </div>

            <div className="launch-actions">
              <Button
                variant={resume ? "secondary" : "primary"}
                icon="play"
                onClick={onStart}
                disabled={!selected?.playable}
                data-testid="start-game"
              >
                {resume ? "Новая игра" : "Начать игру"}
              </Button>
              <Button variant="ghost" icon="settings" onClick={onEditor} data-testid="open-editor">
                Редактор
              </Button>
            </div>
            {selected && !selected.playable ? (
              <Notice inline tone="danger" message="Набор не готов. Заполните его в редакторе." />
            ) : null}
          </section>
        </Card>
      </section>
    </main>
  );
}
