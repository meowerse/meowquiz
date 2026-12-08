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
import { AUTO_RETURN_CHOICES } from "../../core/verdict-timer";
import { applyUpdate, subscribeUpdate, updateState } from "../../services/sw-update";
import {
  fmtMegabytes,
  formatBytes,
  loadStorageStats,
  type StorageStats,
} from "../../services/stats";
import { BrandMark } from "../icons";
import { Button, Card, ConfirmDialog, Field, IconButton, Notice, Stepper } from "../components";
import { useServices } from "../services-context";
import { t, tn, type LanguagePref, type MsgKey } from "../../i18n";

/** One calm line on whether the browser may evict this site's data (web only). */
function PersistNotice() {
  const [persisted, setPersisted] = useState<boolean | null>(null);
  useEffect(() => {
    navigator.storage?.persisted?.().then(setPersisted, () => undefined);
  }, []);
  if (persisted === null) return null;
  return (
    <p className="field-hint" data-testid="persist-notice">
      {persisted ? t("menu.storageProtected") : t("menu.storageUnprotected")}
    </p>
  );
}

/** New user-visible copy of the timer start mode and the unfinished-game actions. */
const TIMER_MODE_TEXT = {
  get label() {
    return t("menu.timerStart");
  },
  get manual() {
    return t("menu.timerManual");
  },
  auto: (seconds: number) => t("menu.timerAuto", { seconds }),
  get hint() {
    return t("menu.timerAutoHint");
  },
};

const SAVED_GAME_TEXT = {
  get finish() {
    return t("ui.finish");
  },
  get remove() {
    return t("ui.delete");
  },
  get finishTitle() {
    return t("menu.finishTitle");
  },
  finishMessage: (title: string) => t("menu.finishBody", { title }),
  get finishConfirm() {
    return t("ui.finishGame");
  },
  get removeTitle() {
    return t("menu.removeTitle");
  },
  removeMessage: (title: string) => t("menu.removeBody", { title }),
  get removeConfirm() {
    return t("menu.removeConfirm");
  },
  finishLabel: (title: string) => t("menu.finishLabel", { title }),
  removeLabel: (title: string) => t("menu.removeLabel", { title }),
};

const READINESS: Record<string, MsgKey> = {
  installing: "offline.installing",
  ready: "offline.ready",
  updating: "offline.updating",
  failed: "offline.failed",
};

/** Menu only: offline readiness, and a waiting update (applying it reloads, so never mid-game). */
function UpdateNotice() {
  const state = useSyncExternalStore(subscribeUpdate, updateState);
  if (state === "none") return null;
  if (state !== "waiting" && state !== "busy") {
    return (
      <p className="field-hint" data-testid="offline-status" data-state={state} role="status">
        {t(READINESS[state] ?? "offline.failed")}
      </p>
    );
  }
  return (
    <div className="resume-head" data-testid="update-notice" data-state={state}>
      <p className="field-hint" role="status">
        {state === "busy" ? t("offline.closeOthers") : t("offline.updateAvailable")}
      </p>
      <Button variant="ghost" onClick={applyUpdate} data-testid="update-apply">
        {t("offline.update")}
      </Button>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  testId = "theme-segmented",
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
  testId?: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label} data-testid={testId}>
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

function restoreSummary(result: { quizzes: number; settings: boolean; session: boolean }): string {
  return (
    t("settings.restored", { quizzes: tn("plural.quizzes", result.quizzes) }) +
    (result.settings ? t("settings.restoredSettings") : "") +
    (result.session ? t("settings.restoredSession") : "")
  );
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
    { value: "auto", label: t("settings.themeSystem") },
    { value: "dark", label: t("settings.themeDark") },
    { value: "light", label: t("settings.themeLight") },
  ];
  const languageOptions: { value: LanguagePref; label: string }[] = [
    { value: "auto", label: t("settings.languageAuto") },
    { value: "ru", label: t("settings.languageRu") },
    { value: "en", label: t("settings.languageEn") },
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
      setError(t("settings.dropBackground"));
      return;
    }
    try {
      const name = await importBackground(storage, file);
      setError("");
      onChange({ ...settings, backgroundImage: name });
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : t("settings.backgroundFailed"));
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
    onChange({ ...DEFAULT_SETTINGS, lastQuizId: settings.lastQuizId, language: settings.language });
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
        setMessage(t("settings.savedTo", { path: path ?? `exports/${backup.filename}` }));
      } else {
        downloadBytes(backup.bytes, backup.filename);
        setMessage(
          t("settings.backupDone", {
            files: tn("plural.files", backup.files),
            value: fmtMegabytes(backup.size / 1024 / 1024),
          }),
        );
      }
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : t("settings.backupFailed"));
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
      if (!bytes) throw new Error(t("settings.backupMissing"));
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
      setMessage(restoreSummary(result));
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : t("settings.restoreFailed"));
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
        throw new Error(t("settings.backupFileSize"));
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
      setMessage(restoreSummary(result));
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : t("settings.restoreFailed"));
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
              {t("ui.settings")}
            </h2>
            <Button variant="primary" onClick={onClose}>
              {t("ui.done")}
            </Button>
          </header>

          <div className="settings-body">
            <section className="settings-section" aria-labelledby="settings-appearance">
              <h3 className="settings-heading" id="settings-appearance">
                {t("settings.appearance")}
              </h3>
              <Segmented
                value={settings.themeMode}
                options={themeOptions}
                onChange={(value) => onChange({ ...settings, themeMode: value })}
                label={t("settings.theme")}
              />
              <Segmented
                value={settings.language}
                options={languageOptions}
                onChange={(value) => onChange({ ...settings, language: value })}
                label={t("settings.language")}
                testId="language-segmented"
              />
              <span className="field-hint">{t("settings.languageHint")}</span>
              <Switch
                checked={settings.reducedMotion}
                onChange={(value) => onChange({ ...settings, reducedMotion: value })}
                label={t("settings.reduceMotion")}
                hint={t("settings.reduceMotionHint")}
                testId="reduced-motion"
              />
              <div className="settings-colors">
                <span className="field-label">{t("settings.customColors")}</span>
                {[
                  {
                    key: "accentColor" as const,
                    label: t("settings.accent"),
                    fallback: base.accent,
                    testId: "accent-color",
                  },
                  {
                    key: "backgroundColor" as const,
                    label: t("settings.background"),
                    fallback: base.bg,
                    testId: "background-color",
                  },
                  {
                    key: "focusColor" as const,
                    label: t("settings.focus"),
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
                          {t("settings.auto")}
                        </button>
                      ) : null}
                    </span>
                  </label>
                ))}
              </div>
              <p className="field-hint">{t("settings.contrastHint")}</p>
              <label className="field">
                <span className="field-label">
                  {t("settings.panelOpacity", { percent: Math.round(settings.panelOpacity * 100) })}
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
                <span className="field-hint">{t("settings.dimHint")}</span>
              </label>
              <label className="field">
                <span className="field-label">
                  {t("settings.uiScale", { percent: Math.round(settings.uiScale * 100) })}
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
                <span className="field-hint">{t("settings.uiScaleHint")}</span>
              </label>
            </section>

            <section className="settings-section" aria-labelledby="settings-game">
              <h3 className="settings-heading" id="settings-game">
                {t("settings.game")}
              </h3>
              <label className="field">
                <span className="field-label">{t("settings.timer")}</span>
                <select
                  className="input"
                  value={settings.timerSeconds}
                  onChange={(event) =>
                    onChange({ ...settings, timerSeconds: Number(event.target.value) })
                  }
                  data-testid="timer-seconds"
                >
                  <option value={0}>{t("settings.timerOff")}</option>
                  {[30, 60, 90, 120, 180, 300].map((seconds) => (
                    <option key={seconds} value={seconds}>
                      {t("settings.seconds", { seconds })}
                    </option>
                  ))}
                </select>
                <span className="field-hint">{t("settings.timerHint")}</span>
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
              <label className="field">
                <span className="field-label">{t("settings.verdictReturn")}</span>
                <select
                  className="input"
                  value={settings.verdictAutoReturn}
                  onChange={(event) =>
                    onChange({ ...settings, verdictAutoReturn: Number(event.target.value) })
                  }
                  data-testid="verdict-auto-return"
                >
                  {AUTO_RETURN_CHOICES.map((seconds) => (
                    <option key={seconds} value={seconds}>
                      {seconds === 0
                        ? t("settings.verdictReturnOff")
                        : t("settings.verdictReturnAfter", { seconds })}
                    </option>
                  ))}
                </select>
                <span className="field-hint">{t("settings.verdictReturnHint")}</span>
              </label>
            </section>

            <section className="settings-section" aria-labelledby="settings-projector">
              <h3 className="settings-heading" id="settings-projector">
                {t("settings.audienceScreen")}
              </h3>
              <p className="settings-status">
                <span
                  className={`live-dot ${viewerConnected ? "is-live" : ""}`.trim()}
                  aria-hidden="true"
                />
                {viewerConnected ? t("settings.connected") : t("settings.notOpen")}
                <Button
                  variant="ghost"
                  icon="monitor"
                  onClick={onToggleViewer}
                  data-testid="toggle-viewer"
                >
                  {viewerConnected ? t("settings.closeScreen") : t("settings.openScreen")}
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
                  {t("settings.moveToMonitor")}
                </Button>
              ) : null}
              {native ? (
                <label className="field">
                  <span className="field-label">{t("settings.monitor")}</span>
                  <select
                    className="input"
                    value={settings.presenterMonitor}
                    onChange={(event) =>
                      onChange({ ...settings, presenterMonitor: Number(event.target.value) })
                    }
                    data-testid="monitor-select"
                  >
                    <option value={-1}>{t("settings.monitorAuto")}</option>
                    {monitors.map((monitor) => (
                      <option key={monitor.index} value={monitor.index}>
                        {t("settings.monitorOption", {
                          n: monitor.index + 1,
                          width: monitor.width,
                          height: monitor.height,
                        })}
                        {monitor.primary ? t("settings.primarySuffix") : ""}
                      </option>
                    ))}
                  </select>
                  <span className="field-hint">
                    {monitors.length > 1
                      ? t("settings.monitorChosen")
                      : t("settings.monitorMissing")}
                  </span>
                </label>
              ) : (
                <p className="field-hint">{t("settings.browserProjector")}</p>
              )}
              {native ? (
                <Switch
                  checked={settings.presenterFullscreen}
                  onChange={(value) => onChange({ ...settings, presenterFullscreen: value })}
                  label={t("settings.openFullscreen")}
                  hint={
                    monitors.length > 1
                      ? t("settings.fullscreenRecommended")
                      : t("settings.fullscreenWhenSecond")
                  }
                  testId="presenter-fullscreen"
                />
              ) : null}
              <label className="field">
                <span className="field-label">
                  {t("settings.presenterScale", {
                    percent: Math.round(settings.presenterScale * 100),
                  })}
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
                <span className="field-hint">{t("settings.scaleHint")}</span>
              </label>
            </section>

            <section className="settings-section" aria-labelledby="settings-background">
              <h3 className="settings-heading" id="settings-background">
                {t("settings.stageBackground")}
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
                    <img src={previewUrl} alt={t("settings.backgroundPreview")} />
                    <span
                      className="background-preview-scrim"
                      style={{ opacity: settings.backgroundDim }}
                      aria-hidden="true"
                    />
                  </>
                ) : (
                  <span className="background-preview-empty">{t("settings.noImage")}</span>
                )}
                <span className="background-preview-hint">{t("settings.dropHere")}</span>
              </div>
              <span className="field-label">{t("settings.ownImage")}</span>
              <div className="media-row">
                <Button
                  variant="secondary"
                  icon="image"
                  onClick={() => backgroundInput.current?.click()}
                >
                  {t("settings.upload")}
                </Button>
                {settings.backgroundImage ? (
                  <Button variant="danger" icon="trash" onClick={removeBackground}>
                    {t("settings.remove")}
                  </Button>
                ) : null}
              </div>
              {settings.backgroundImage ? (
                <label className="field">
                  <span className="field-hint">
                    {t("settings.dim", { percent: Math.round(settings.backgroundDim * 100) })}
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
                {t("settings.data")}
              </h3>
              <p className="field-hint">{t("settings.backupAbout")}</p>
              {native ? null : <PersistNotice />}
              {native ? null : (
                <details className="field-hint" data-testid="offline-recovery">
                  <summary>{t("settings.troubleshoot")}</summary>
                  <ol>
                    <li>{t("settings.tipBackup")}</li>
                    <li>{t("settings.tipClose")}</li>
                    <li>{t("settings.tipWorker")}</li>
                    <li>{t("settings.tipAddress")}</li>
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
                  {busy === "export" ? t("settings.saving") : t("settings.downloadBackup")}
                </Button>
                <Button
                  variant="ghost"
                  icon="upload"
                  onClick={() => restoreInput.current?.click()}
                  disabled={busy !== ""}
                  data-testid="restore-backup"
                >
                  {busy === "import" ? t("settings.restoring") : t("settings.restore")}
                </Button>
                {native && lastExport ? (
                  <Button
                    variant="ghost"
                    icon="upload"
                    onClick={() => void onRestoreExport()}
                    disabled={busy !== ""}
                    data-testid="restore-last-export"
                  >
                    {t("settings.restoreLast")}
                  </Button>
                ) : null}
                {native ? (
                  <Button variant="ghost" icon="monitor" onClick={() => void openDataFolder()}>
                    {t("settings.dataFolder")}
                  </Button>
                ) : null}
              </div>
              {native && info ? (
                <p className="field-hint settings-path" title={info.root}>
                  {info.portable ? t("settings.portableFolder") : t("settings.userFolder")}:{" "}
                  {info.root}
                </p>
              ) : null}
              {stats ? (
                <dl className="stats-grid" data-testid="storage-stats">
                  <div>
                    <dt>{t("editor.quizzes")}</dt>
                    <dd>
                      {stats.quizzes.files} · {formatBytes(stats.quizzes.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("settings.images")}</dt>
                    <dd>
                      {stats.media.files} · {formatBytes(stats.media.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("settings.backgrounds")}</dt>
                    <dd>
                      {stats.backgrounds.files} · {formatBytes(stats.backgrounds.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("settings.total")}</dt>
                    <dd>
                      {tn("plural.files", stats.totalFiles)} · {formatBytes(stats.totalBytes)}
                    </dd>
                  </div>
                </dl>
              ) : null}
              <Button variant="ghost" onClick={() => void loadStorageStats(storage).then(setStats)}>
                {t("settings.refreshInfo")}
              </Button>
              {message ? <p className="field-hint settings-ok">{message}</p> : null}
            </section>

            <section className="settings-section" aria-labelledby="settings-keys">
              <h3 className="settings-heading" id="settings-keys">
                {t("settings.hotkeys")}
              </h3>
              <dl className="shortcut-list">
                <div>
                  <dt>F10</dt>
                  <dd>{t("settings.keyViewer")}</dd>
                </div>
                <div>
                  <dt>F11</dt>
                  <dd>{t("settings.keyFullscreen")}</dd>
                </div>
                <div>
                  <dt>{t("settings.keySpace")}</dt>
                  <dd>{t("settings.keyReveal")}</dd>
                </div>
                <div>
                  <dt>1 / 2</dt>
                  <dd>{t("settings.keyVerdict")}</dd>
                </div>
                <div>
                  <dt>Esc</dt>
                  <dd>{t("settings.keyBack")}</dd>
                </div>
                <div>
                  <dt>Ctrl + S</dt>
                  <dd>{t("settings.keySave")}</dd>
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
              {t("settings.reset")}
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
        title={t("settings.resetTitle")}
        message={t("settings.resetBody")}
        confirmLabel={t("settings.resetConfirm")}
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
  onConnect,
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
  onConnect?: () => void;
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
        {t("menu.skipToContent")}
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
              {t("ui.projector")}
            </span>
          ) : null}
          <IconButton name="maximize" label={t("ui.fullscreen")} onClick={onFullscreen} />
          <IconButton name="monitor" label={t("ui.projector")} onClick={onOpenViewer} />
          {onConnect ? (
            <button
              type="button"
              className="button button-ghost"
              data-testid="connect-open"
              onClick={onConnect}
            >
              {t("connect.open")}
            </button>
          ) : null}
          <IconButton name="settings" label={t("ui.settings")} onClick={onSettings} />
        </div>
      </header>

      <section className="menu-panel" id="main">
        <h1 className="title">{t("settings.game")}</h1>
        <UpdateNotice />

        <Card className="launch-card">
          {resume ? (
            <section className="resume-block" aria-labelledby="resume-heading">
              <div className="resume-info">
                <div className="resume-head">
                  <span className="eyebrow" id="resume-heading">
                    {t("menu.unfinished")}
                  </span>
                  <span className="value-chip tabular">
                    {resume.answered} / {resume.total}
                  </span>
                </div>
                <p className="resume-title" title={resume.title}>
                  {resume.title}
                </p>
                <progress
                  className="resume-progress"
                  value={resume.answered}
                  max={Math.max(resume.total, 1)}
                  aria-label={t("menu.progress", {
                    answered: resume.answered,
                    total: resume.total,
                  })}
                />
              </div>
              <div className="resume-actions">
                <Button variant="primary" icon="play" onClick={onResume} data-testid="resume-game">
                  {t("menu.continue")}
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
                {t("menu.newGame")}
              </p>
            ) : null}
            <Field label={t("menu.quiz")}>
              <select
                className="input"
                value={selectedId}
                onChange={(event) => onSelect(event.target.value)}
                data-testid="quiz-select"
              >
                {quizzes.length === 0 ? <option value="">{t("menu.noQuizzes")}</option> : null}
                {quizzes.map((quiz) => (
                  <option key={quiz.id} value={quiz.id}>
                    {quiz.title}
                    {quiz.playable ? "" : t("editor.draftSuffix")}
                  </option>
                ))}
              </select>
            </Field>
            <p className="hint">{selected ? selected.summary : t("menu.createInEditor")}</p>

            <div className="launch-row">
              <span className="field-label">{t("menu.teams")}</span>
              <Stepper
                value={teamCount}
                min={2}
                max={5}
                onChange={onTeamCount}
                label={t("menu.teams")}
              />
            </div>

            <div className="launch-actions">
              <Button
                variant={resume ? "secondary" : "primary"}
                icon="play"
                onClick={() => (resume ? setConfirmNew(true) : onStart())}
                disabled={!selected?.playable}
                data-testid="start-game"
              >
                {resume ? t("menu.newGame") : t("menu.startGame")}
              </Button>
              <Button
                variant="secondary"
                icon="settings"
                onClick={onEditor}
                data-testid="open-editor"
              >
                {t("editor.title")}
              </Button>
            </div>
            {selected && !selected.playable ? (
              <Notice inline tone="danger" message={t("menu.quizNotReady")} />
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
        title={t("menu.startNewTitle")}
        message={t("menu.startNewBody")}
        confirmLabel={t("menu.newGame")}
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
