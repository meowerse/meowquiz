import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type DragEvent,
} from "react";
import type { StorageAdapter, StorageInfo } from "../../contracts/storage";
import { defaultBase } from "../../core/palette";
import { DEFAULT_SETTINGS, type Settings, type ThemeMode } from "../../core/settings";
import { importBackground, readBackgroundBlob } from "../../services/backgrounds";
import type { QuizSummary } from "../../services/library";
import {
  downloadBytes,
  isTauri,
  listMonitors,
  openDataFolder,
  openViewer,
  saveExportFile,
  setWindowGeometry,
  type MonitorInfo,
} from "../../services/shell";
import { applyUpdate, subscribeUpdate, updateState } from "../../services/sw-update";
import { formatBytes, loadStorageStats, type StorageStats } from "../../services/stats";
import { BrandMark } from "../icons";
import { Button, Card, ConfirmDialog, Field, IconButton, Notice, Stepper } from "../components";
import { useServices } from "../services-context";

/** One calm line on whether the browser may evict this site's data (web only). */
function PersistNotice() {
  const [persisted, setPersisted] = useState<boolean | null>(null);
  useEffect(() => {
    navigator.storage?.persisted?.().then(setPersisted, () => undefined);
  }, []);
  if (persisted === null) return null;
  return (
    <p className="field-hint" data-testid="persist-notice">
      {persisted
        ? "Данные защищены от очистки браузером"
        : "Браузер может очистить данные этого сайта — скачайте резервную копию"}
    </p>
  );
}

/** New user-visible copy of the timer start mode and the unfinished-game actions. */
const TIMER_MODE_TEXT = {
  label: "Запуск таймера",
  manual: "Вручную",
  auto: (seconds: number) => `Автозапуск через ${seconds} с`,
  hint: "Автозапуск даёт время прочитать вопрос вслух: сначала виден отсчёт ожидания. Таймер не открывает ответ и не ставит вердикт.",
};

const SAVED_GAME_TEXT = {
  finish: "Завершить",
  remove: "Удалить",
  finishTitle: "Завершить игру?",
  finishMessage: (title: string) =>
    `«${title}» перейдёт к итогам. Очки сохранятся, неигранные вопросы будут закрыты без очков.`,
  finishConfirm: "Завершить игру",
  removeTitle: "Удалить игру?",
  removeMessage: (title: string) =>
    `Незавершённая игра «${title}» будет удалена безвозвратно. Наборы вопросов не пострадают.`,
  removeConfirm: "Удалить игру",
  finishLabel: (title: string) => `Завершить игру «${title}»`,
  removeLabel: (title: string) => `Удалить игру «${title}»`,
};

const READINESS: Record<string, string> = {
  installing: "Загрузка для работы офлайн…",
  ready: "Доступно офлайн",
  updating: "Скачивается новая версия…",
  failed: "Офлайн-режим недоступен",
};

/** Menu only: offline readiness, and a waiting update (applying it reloads, so never mid-game). */
function UpdateNotice() {
  const state = useSyncExternalStore(subscribeUpdate, updateState);
  if (state === "none") return null;
  if (state !== "waiting" && state !== "busy") {
    return (
      <p className="field-hint" data-testid="offline-status" data-state={state} role="status">
        {READINESS[state]}
      </p>
    );
  }
  return (
    <div className="resume-head" data-testid="update-notice" data-state={state}>
      <p className="field-hint" role="status">
        {state === "busy"
          ? "Закройте остальные окна MeowQuiz и нажмите «Обновить» снова"
          : "Доступна новая версия"}
      </p>
      <Button variant="ghost" onClick={applyUpdate} data-testid="update-apply">
        Обновить
      </Button>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label} data-testid="theme-segmented">
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={`segmented-option ${value === option.value ? "is-active" : ""}`.trim()}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Switch({
  checked,
  onChange,
  label,
  hint,
  testId,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch-row ${checked ? "is-on" : ""}`.trim()}
      onClick={() => onChange(!checked)}
      data-testid={testId}
    >
      <span className="switch-copy">
        <span className="switch-label">{label}</span>
        {hint ? <span className="field-hint">{hint}</span> : null}
      </span>
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </button>
  );
}

function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/** Live 16:9 wallpaper preview, including the scrim the projector will apply. */
function useBackgroundPreview(storage: StorageAdapter, name: string) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setUrl(null);
    if (!name) return undefined;
    void readBackgroundBlob(storage, name).then((blob) => {
      if (!active || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [storage, name]);
  return url;
}

export function SettingsDialog({
  open,
  settings,
  theme,
  viewerConnected,
  onChange,
  onToggleViewer,
  onRestored,
  onBeforeRestore,
  onClose,
}: {
  open: boolean;
  settings: Settings;
  theme: "dark" | "light";
  viewerConnected: boolean;
  onChange: (settings: Settings) => void;
  onToggleViewer: () => void;
  onRestored: () => Promise<void>;
  /** Flush queued session writes before the archive replaces session.json. */
  onBeforeRestore: () => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const restoreInput = useRef<HTMLInputElement>(null);
  const { storage } = useServices();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const [busy, setBusy] = useState<"" | "export" | "import">("");
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [lastExport, setLastExport] = useState("");
  const [dragging, setDragging] = useState(false);
  const previewUrl = useBackgroundPreview(storage, settings.backgroundImage);
  const base = defaultBase(theme);
  const native = isTauri();
  const themeOptions: { value: ThemeMode; label: string }[] = [
    { value: "auto", label: "Система" },
    { value: "dark", label: "Тёмная" },
    { value: "light", label: "Светлая" },
  ];

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setError("");
    setMessage("");
    void listMonitors().then(setMonitors);
    void loadStorageStats(storage)
      .then(setStats)
      .catch(() => setStats(null));
    void storage
      .list("exports")
      .then((names) => {
        const backups = names.filter((name) => name.toLowerCase().endsWith(".mquiz")).toSorted();
        setLastExport(backups.at(-1) ?? "");
      })
      .catch(() => setLastExport(""));
    void storage
      .info()
      .then(setInfo)
      .catch(() => setInfo(null));
  }, [open, storage]);

  const acceptBackground = async (file: File): Promise<void> => {
    if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
      setError("Перетащите изображение: PNG, JPEG или WebP");
      return;
    }
    try {
      const name = await importBackground(storage, file);
      setError("");
      onChange({ ...settings, backgroundImage: name });
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "Не удалось загрузить фон");
    }
  };

  const onBackground = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) await acceptBackground(file);
  };

  const onDropBackground = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) await acceptBackground(file);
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
    void setWindowGeometry({
      width: DEFAULT_SETTINGS.windowWidth,
      height: DEFAULT_SETTINGS.windowHeight,
      x: -1,
      y: -1,
    }).catch(() => undefined);
    setResetOpen(false);
  };

  const onExport = async (): Promise<void> => {
    setBusy("export");
    setError("");
    setMessage("");
    try {
      const backup = await (await import("../../services/backup")).exportBackup(storage);
      if (native) {
        const path = await saveExportFile(backup.bytes, backup.filename);
        setLastExport(backup.filename);
        setMessage(`Сохранено: ${path ?? `exports/${backup.filename}`}`);
      } else {
        downloadBytes(backup.bytes, backup.filename);
        setMessage(
          `Резервная копия: ${backup.files} файлов, ${(backup.size / 1024 / 1024).toFixed(1)} МБ`,
        );
      }
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "Не удалось создать копию");
    } finally {
      setBusy("");
    }
  };

  const onRestoreExport = async (): Promise<void> => {
    if (!lastExport) return;
    setBusy("import");
    setError("");
    setMessage("");
    try {
      const bytes = await storage.readBytes(`exports/${lastExport}`);
      if (!bytes) throw new Error("Копия не найдена");
      await onBeforeRestore();
      const result = await (await import("../../services/backup")).restoreBackup(storage, bytes);
      await onRestored();
      void loadStorageStats(storage).then(setStats);
      void storage.info().then(setInfo);
      void storage.list("exports").then((names) =>
        setLastExport(
          names
            .filter((name) => name.toLowerCase().endsWith(".mquiz"))
            .toSorted()
            .at(-1) ?? "",
        ),
      );
      setMessage(
        `Восстановлено: ${result.quizzes} ${plural(
          result.quizzes,
          "набор",
          "набора",
          "наборов",
        )}${result.settings ? " · настройки" : ""}${result.session ? " · сохранённая игра" : ""}`,
      );
    } catch (restoreError) {
      setError(
        restoreError instanceof Error ? restoreError.message : "Не удалось восстановить копию",
      );
    } finally {
      setBusy("");
    }
  };

  const onRestore = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy("import");
    setError("");
    setMessage("");
    try {
      // Loaded on demand: backup.ts pulls fflate, which must stay out of the main chunk.
      const backup = await import("../../services/backup");
      if (file.size === 0 || file.size > backup.MAX_BACKUP) {
        throw new Error("Файл копии пустой или больше 512 МБ");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      await onBeforeRestore();
      const result = await backup.restoreBackup(storage, bytes);
      await onRestored();
      void loadStorageStats(storage).then(setStats);
      void storage.info().then(setInfo);
      void storage.list("exports").then((names) =>
        setLastExport(
          names
            .filter((name) => name.toLowerCase().endsWith(".mquiz"))
            .toSorted()
            .at(-1) ?? "",
        ),
      );
      setMessage(
        `Восстановлено: ${result.quizzes} ${plural(
          result.quizzes,
          "набор",
          "набора",
          "наборов",
        )}${result.settings ? " · настройки" : ""}${result.session ? " · сохранённая игра" : ""}`,
      );
    } catch (restoreError) {
      setError(
        restoreError instanceof Error ? restoreError.message : "Не удалось восстановить копию",
      );
    } finally {
      setBusy("");
    }
  };

  return (
    <>
      <dialog
        ref={ref}
        className="dialog settings-dialog"
        aria-labelledby="settings-title"
        onCancel={onClose}
      >
        <div className="dialog-panel settings-panel">
          <header className="settings-header">
            <h2 id="settings-title" className="dialog-title">
              Настройки
            </h2>
            <Button variant="primary" onClick={onClose}>
              Готово
            </Button>
          </header>

          <div className="settings-body">
            <section className="settings-section" aria-labelledby="settings-appearance">
              <h3 className="settings-heading" id="settings-appearance">
                Внешний вид
              </h3>
              <Segmented
                value={settings.themeMode}
                options={themeOptions}
                onChange={(value) => onChange({ ...settings, themeMode: value })}
                label="Тема"
              />
              <Switch
                checked={settings.reducedMotion}
                onChange={(value) => onChange({ ...settings, reducedMotion: value })}
                label="Меньше движения"
                hint="Отключает анимации и переходы"
                testId="reduced-motion"
              />
              <div className="settings-colors">
                <span className="field-label">Свои цвета</span>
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
                        onChange={(event) =>
                          onChange({ ...settings, [field.key]: event.target.value })
                        }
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
              </div>
              <p className="field-hint">
                Контраст текста, кнопок и фокуса проверяется автоматически для любого цвета.
              </p>
              <label className="field">
                <span className="field-label">
                  Прозрачность панелей · {Math.round(settings.panelOpacity * 100)}%
                </span>
                <input
                  type="range"
                  className="range"
                  min="0.55"
                  max="1"
                  step="0.01"
                  value={settings.panelOpacity}
                  onChange={(event) =>
                    onChange({ ...settings, panelOpacity: Number(event.target.value) })
                  }
                  data-testid="panel-opacity"
                />
                <span className="field-hint">
                  Меньше — сильнее виден фон сцены; текст остаётся читаемым.
                </span>
              </label>
              <label className="field">
                <span className="field-label">
                  Масштаб интерфейса · {Math.round(settings.uiScale * 100)}%
                </span>
                <input
                  type="range"
                  className="range"
                  min="0.8"
                  max="1.4"
                  step="0.05"
                  value={settings.uiScale}
                  onChange={(event) =>
                    onChange({ ...settings, uiScale: Number(event.target.value) })
                  }
                  data-testid="ui-scale"
                />
                <span className="field-hint">Кнопки и текст на экране ведущего.</span>
              </label>
            </section>

            <section className="settings-section" aria-labelledby="settings-game">
              <h3 className="settings-heading" id="settings-game">
                Игра
              </h3>
              <label className="field">
                <span className="field-label">Таймер вопроса</span>
                <select
                  className="input"
                  value={settings.timerSeconds}
                  onChange={(event) =>
                    onChange({ ...settings, timerSeconds: Number(event.target.value) })
                  }
                  data-testid="timer-seconds"
                >
                  <option value={0}>Выключен</option>
                  {[30, 60, 90, 120, 180, 300].map((seconds) => (
                    <option key={seconds} value={seconds}>
                      {seconds} секунд
                    </option>
                  ))}
                </select>
                <span className="field-hint">
                  Запускается ведущим вручную на экране вопроса; очки не меняет.
                </span>
              </label>
              <label className="field">
                <span className="field-label">{TIMER_MODE_TEXT.label}</span>
                <select
                  className="input"
                  value={settings.timerAutoDelay}
                  disabled={settings.timerSeconds <= 0}
                  onChange={(event) =>
                    onChange({ ...settings, timerAutoDelay: Number(event.target.value) })
                  }
                  data-testid="timer-autostart"
                >
                  <option value={0}>{TIMER_MODE_TEXT.manual}</option>
                  {[3, 5, 10].map((seconds) => (
                    <option key={seconds} value={seconds}>
                      {TIMER_MODE_TEXT.auto(seconds)}
                    </option>
                  ))}
                </select>
                <span className="field-hint">{TIMER_MODE_TEXT.hint}</span>
              </label>
            </section>

            <section className="settings-section" aria-labelledby="settings-projector">
              <h3 className="settings-heading" id="settings-projector">
                Экран зрителей
              </h3>
              <p className="settings-status">
                <span
                  className={`live-dot ${viewerConnected ? "is-live" : ""}`.trim()}
                  aria-hidden="true"
                />
                {viewerConnected ? "Подключён" : "Не открыт"}
                <Button
                  variant="ghost"
                  icon="monitor"
                  onClick={onToggleViewer}
                  data-testid="toggle-viewer"
                >
                  {viewerConnected ? "Закрыть экран" : "Открыть экран"}
                </Button>
              </p>
              {viewerConnected && native ? (
                <Button
                  variant="ghost"
                  icon="monitor"
                  onClick={() =>
                    void openViewer({
                      fullscreen: settings.presenterFullscreen,
                      monitor: settings.presenterMonitor,
                    })
                  }
                >
                  Переместить на выбранный монитор
                </Button>
              ) : null}
              {native ? (
                <label className="field">
                  <span className="field-label">Монитор</span>
                  <select
                    className="input"
                    value={settings.presenterMonitor}
                    onChange={(event) =>
                      onChange({ ...settings, presenterMonitor: Number(event.target.value) })
                    }
                    data-testid="monitor-select"
                  >
                    <option value={-1}>Авто · второй экран</option>
                    {monitors.map((monitor) => (
                      <option key={monitor.index} value={monitor.index}>
                        Монитор {monitor.index + 1} · {monitor.width}×{monitor.height}
                        {monitor.primary ? " (основной)" : ""}
                      </option>
                    ))}
                  </select>
                  <span className="field-hint">
                    {monitors.length > 1
                      ? "Проектор откроется на выбранном мониторе."
                      : "Второй монитор не найден — проектор откроется окном, чтобы не закрыть ведущего."}
                  </span>
                </label>
              ) : (
                <p className="field-hint">
                  В браузере проектор открывается отдельным окном — перенесите его на второй экран и
                  нажмите «На весь экран».
                </p>
              )}
              {native ? (
                <Switch
                  checked={settings.presenterFullscreen}
                  onChange={(value) => onChange({ ...settings, presenterFullscreen: value })}
                  label="Открывать на весь экран"
                  hint={
                    monitors.length > 1
                      ? "Рекомендуется, когда проектор на втором экране"
                      : "Сработает, когда подключён второй экран"
                  }
                  testId="presenter-fullscreen"
                />
              ) : null}
              <label className="field">
                <span className="field-label">
                  Масштаб текста проектора · {Math.round(settings.presenterScale * 100)}%
                </span>
                <input
                  type="range"
                  className="range"
                  min="0.8"
                  max="2"
                  step="0.05"
                  value={settings.presenterScale}
                  onChange={(event) =>
                    onChange({ ...settings, presenterScale: Number(event.target.value) })
                  }
                  data-testid="presenter-scale"
                />
                <span className="field-hint">Для больших залов текст можно увеличить до 200%.</span>
              </label>
            </section>

            <section className="settings-section" aria-labelledby="settings-background">
              <h3 className="settings-heading" id="settings-background">
                Фон сцены
              </h3>
              <div
                className={`background-preview ${dragging ? "is-dragging" : ""}`.trim()}
                data-testid="background-preview"
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => void onDropBackground(event)}
              >
                {previewUrl ? (
                  <>
                    <img src={previewUrl} alt="Предпросмотр фона" />
                    <span
                      className="background-preview-scrim"
                      style={{ opacity: settings.backgroundDim }}
                      aria-hidden="true"
                    />
                  </>
                ) : (
                  <span className="background-preview-empty">Без картинки · чистый фон</span>
                )}
                <span className="background-preview-hint">Перетащите картинку сюда</span>
              </div>
              <span className="field-label">Своя картинка</span>
              <div className="media-row">
                <Button
                  variant="secondary"
                  icon="image"
                  onClick={() => backgroundInput.current?.click()}
                >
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
                    className="range"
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
            </section>

            <section className="settings-section" aria-labelledby="settings-data">
              <h3 className="settings-heading" id="settings-data">
                Данные
              </h3>
              <p className="field-hint">
                Резервная копия содержит все наборы, картинки, фон, настройки и сохранённую игру. Её
                можно перенести на другой компьютер или флешку.
              </p>
              {native ? null : <PersistNotice />}
              {native ? null : (
                <details className="field-hint" data-testid="offline-recovery">
                  <summary>Если офлайн-режим или обновление работает неправильно</summary>
                  <ol>
                    <li>Сначала нажмите «Скачать копию» и сохраните файл .mquiz.</li>
                    <li>
                      Закройте все окна приложения и откройте сайт снова: новая версия применяется
                      при следующем визите.
                    </li>
                    <li>
                      Если не помогло: в настройках сайта удалите service worker (но не данные
                      сайта) и обновите страницу.
                    </li>
                    <li>
                      Данные хранятся отдельно для каждого адреса. Переходя со старого адреса вида
                      *.workers.dev на quiz.alxnko.dev, сначала скачайте копию, затем восстановите
                      её на новом адресе.
                    </li>
                  </ol>
                </details>
              )}
              <div className="settings-data-actions">
                <Button
                  variant="ghost"
                  icon="download"
                  onClick={() => void onExport()}
                  disabled={busy !== ""}
                  data-testid="export-backup"
                >
                  {busy === "export" ? "Сохранение…" : "Скачать копию"}
                </Button>
                <Button
                  variant="ghost"
                  icon="upload"
                  onClick={() => restoreInput.current?.click()}
                  disabled={busy !== ""}
                  data-testid="restore-backup"
                >
                  {busy === "import" ? "Восстановление…" : "Восстановить"}
                </Button>
                {native && lastExport ? (
                  <Button
                    variant="ghost"
                    icon="upload"
                    onClick={() => void onRestoreExport()}
                    disabled={busy !== ""}
                    data-testid="restore-last-export"
                  >
                    Восстановить последнюю
                  </Button>
                ) : null}
                {native ? (
                  <Button variant="ghost" icon="monitor" onClick={() => void openDataFolder()}>
                    Папка данных
                  </Button>
                ) : null}
              </div>
              {native && info ? (
                <p className="field-hint settings-path" title={info.root}>
                  {info.portable ? "Портативная папка" : "Папка пользователя"}: {info.root}
                </p>
              ) : null}
              {stats ? (
                <dl className="stats-grid" data-testid="storage-stats">
                  <div>
                    <dt>Наборы</dt>
                    <dd>
                      {stats.quizzes.files} · {formatBytes(stats.quizzes.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Изображения</dt>
                    <dd>
                      {stats.media.files} · {formatBytes(stats.media.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Фоны</dt>
                    <dd>
                      {stats.backgrounds.files} · {formatBytes(stats.backgrounds.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Всего</dt>
                    <dd>
                      {stats.totalFiles} файлов · {formatBytes(stats.totalBytes)}
                    </dd>
                  </div>
                </dl>
              ) : null}
              <Button variant="ghost" onClick={() => void loadStorageStats(storage).then(setStats)}>
                Обновить сведения
              </Button>
              {message ? <p className="field-hint settings-ok">{message}</p> : null}
            </section>

            <section className="settings-section" aria-labelledby="settings-keys">
              <h3 className="settings-heading" id="settings-keys">
                Горячие клавиши
              </h3>
              <dl className="shortcut-list">
                <div>
                  <dt>F10</dt>
                  <dd>Открыть или закрыть экран зрителей</dd>
                </div>
                <div>
                  <dt>F11</dt>
                  <dd>Полный экран ведущего</dd>
                </div>
                <div>
                  <dt>Пробел</dt>
                  <dd>Показать ответ</dd>
                </div>
                <div>
                  <dt>1 / 2</dt>
                  <dd>Верно / неверно</dd>
                </div>
                <div>
                  <dt>Esc</dt>
                  <dd>Вернуться к полю</dd>
                </div>
                <div>
                  <dt>Ctrl + S</dt>
                  <dd>Сохранить набор в редакторе</dd>
                </div>
              </dl>
            </section>
          </div>

          <footer className="settings-footer">
            <Button
              variant="ghost"
              icon="trash"
              className="dialog-reset"
              onClick={() => setResetOpen(true)}
            >
              Сбросить настройки
            </Button>
          </footer>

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
          <input
            ref={restoreInput}
            type="file"
            accept=".mquiz,.zip"
            className="visually-hidden"
            data-testid="restore-input"
            onChange={(event) => void onRestore(event)}
            tabIndex={-1}
            aria-hidden="true"
          />
        </div>
      </dialog>
      <ConfirmDialog
        open={resetOpen}
        title="Сбросить настройки?"
        message="Тема, цвета, фон, монитор и число команд вернутся к значениям по умолчанию."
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
  viewerConnected,
  resume,
  onResume,
  onFinish,
  onDelete,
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
  viewerConnected: boolean;
  resume: { title: string; answered: number; total: number } | null;
  onResume: () => void;
  onFinish: () => void;
  onDelete: () => void;
  onSettings: () => void;
  onFullscreen: () => void;
}) {
  const selected = quizzes.find((quiz) => quiz.id === selectedId) ?? null;
  // A saved unfinished game is overwritten by a new one: ask first.
  const [confirmNew, setConfirmNew] = useState(false);
  const [confirmSaved, setConfirmSaved] = useState<"finish" | "delete" | null>(null);

  return (
    <main className="app app-menu">
      <a className="skip-link" href="#main">
        Перейти к содержимому
      </a>
      <header className="toolbar">
        <div className="menu-brand">
          <BrandMark size={32} />
          <span className="brand-name">MeowQuiz</span>
        </div>
        <div className="toolbar-actions">
          {viewerConnected ? (
            <span className="viewer-status is-live" data-testid="viewer-status">
              <span className="live-dot" aria-hidden="true" />
              Проектор
            </span>
          ) : null}
          <IconButton name="maximize" label="Во весь экран" onClick={onFullscreen} />
          <IconButton name="monitor" label="Проектор" onClick={onOpenViewer} />
          <IconButton name="settings" label="Настройки" onClick={onSettings} />
        </div>
      </header>

      <section className="menu-panel" id="main">
        <h1 className="title">Игра</h1>
        <UpdateNotice />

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
              <div className="resume-actions">
                <Button variant="primary" icon="play" onClick={onResume} data-testid="resume-game">
                  Продолжить
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => setConfirmSaved("finish")}
                  aria-label={SAVED_GAME_TEXT.finishLabel(resume.title)}
                  data-testid="finish-saved"
                >
                  {SAVED_GAME_TEXT.finish}
                </Button>
                <Button
                  variant="danger"
                  icon="trash"
                  onClick={() => setConfirmSaved("delete")}
                  aria-label={SAVED_GAME_TEXT.removeLabel(resume.title)}
                  data-testid="delete-saved"
                >
                  {SAVED_GAME_TEXT.remove}
                </Button>
              </div>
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
                onClick={() => (resume ? setConfirmNew(true) : onStart())}
                disabled={!selected?.playable}
                data-testid="start-game"
              >
                {resume ? "Новая игра" : "Начать игру"}
              </Button>
              <Button
                variant="secondary"
                icon="settings"
                onClick={onEditor}
                data-testid="open-editor"
              >
                Редактор
              </Button>
            </div>
            {selected && !selected.playable ? (
              <Notice inline tone="danger" message="Набор не готов. Заполните его в редакторе." />
            ) : null}
          </section>
        </Card>
      </section>
      <ConfirmDialog
        open={confirmSaved === "finish"}
        title={SAVED_GAME_TEXT.finishTitle}
        message={SAVED_GAME_TEXT.finishMessage(resume?.title ?? "")}
        confirmLabel={SAVED_GAME_TEXT.finishConfirm}
        tone="primary"
        onConfirm={() => {
          setConfirmSaved(null);
          onFinish();
        }}
        onCancel={() => setConfirmSaved(null)}
      />
      <ConfirmDialog
        open={confirmSaved === "delete"}
        title={SAVED_GAME_TEXT.removeTitle}
        message={SAVED_GAME_TEXT.removeMessage(resume?.title ?? "")}
        confirmLabel={SAVED_GAME_TEXT.removeConfirm}
        onConfirm={() => {
          setConfirmSaved(null);
          onDelete();
        }}
        onCancel={() => setConfirmSaved(null)}
      />
      <ConfirmDialog
        open={confirmNew}
        title="Начать новую игру?"
        message="Сохранённая незавершённая игра будет заменена."
        confirmLabel="Новая игра"
        tone="primary"
        onConfirm={() => {
          setConfirmNew(false);
          onStart();
        }}
        onCancel={() => setConfirmNew(false)}
      />
    </main>
  );
}
