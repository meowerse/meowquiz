import "../../styles/picker.css";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyEvent,
} from "react";
import type { StorageAdapter, StorageInfo } from "../../contracts/storage";
import { defaultBase } from "../../core/palette";
import { DEFAULT_SETTINGS, type Settings, type ThemeMode } from "../../core/settings";
import { AUTO_RETURN_CHOICES } from "../../core/verdict-timer";
import { importBackground, readBackgroundBlob } from "../../services/backgrounds";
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
import {
  fmtMegabytes,
  formatBytes,
  loadStorageStats,
  type StorageStats,
} from "../../services/stats";
import { Button, ConfirmDialog, LockedHint, useDialogDismiss } from "../components";
import { Icon, type IconName } from "../icons";
import { useServices } from "../services-context";
import { t, tn, type LanguagePref } from "../../i18n";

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
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelId}
      {...(hint ? { "aria-describedby": hintId } : {})}
      className={`switch-row ${checked ? "is-on" : ""}`.trim()}
      onClick={() => onChange(!checked)}
      data-testid={testId}
    >
      <span className="switch-copy">
        <span className="switch-label" id={labelId}>
          {label}
        </span>
        {hint ? (
          <span className="field-hint" id={hintId}>
            {hint}
          </span>
        ) : null}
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

type TabId = "general" | "game" | "look" | "data";

/** Data-driven so another tab (e.g. an online account) is one more row. */
const TABS: { id: TabId; icon: IconName; label: () => string }[] = [
  { id: "general", icon: "settings", label: () => t("settings.tabGeneral") },
  { id: "game", icon: "play", label: () => t("settings.tabGame") },
  { id: "look", icon: "image", label: () => t("settings.tabLook") },
  { id: "data", icon: "download", label: () => t("settings.tabData") },
];

/** The last tab survives closing the dialog, for the session only. */
let lastTab: TabId = "general";

const isTextTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName));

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
  const keysRef = useRef<HTMLDialogElement>(null);
  const backgroundInput = useRef<HTMLInputElement>(null);
  const restoreInput = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  const { storage, cloud } = useServices();
  const [tab, setTab] = useState<TabId>(lastTab);
  const [wide, setWide] = useState(false);
  const [dataSeen, setDataSeen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const [busy, setBusy] = useState<"" | "export" | "import">("");
  // A backup or restore in flight must finish; every other change applies instantly.
  const [hint, setHint] = useState("");
  const dismiss = useDialogDismiss(
    onClose,
    busy === ""
      ? false
      : t(busy === "export" ? "settings.lockedSaving" : "settings.lockedRestoring"),
    open,
    setHint,
  );
  const keysDismiss = useDialogDismiss(() => setKeysOpen(false), false, keysOpen);
  useEffect(() => {
    if (busy === "") setHint("");
  }, [busy]);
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
    if (open && !dialog.open) {
      dialog.showModal();
      tabRefs.current[lastTab]?.focus();
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = keysRef.current;
    if (!dialog) return;
    if (keysOpen && !dialog.open) dialog.showModal();
    else if (!keysOpen && dialog.open) dialog.close();
  }, [keysOpen]);

  // «?» opens the shortcut sheet; never while typing, nor over another dialog.
  useEffect(() => {
    if (!open || keysOpen || resetOpen) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "?" || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTextTarget(event.target)) return;
      event.preventDefault();
      setKeysOpen(true);
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [open, keysOpen, resetOpen]);

  useEffect(() => {
    if (!open) return;
    setError("");
    setMessage("");
    void listMonitors().then(setMonitors);
  }, [open]);

  useEffect(() => {
    // The rail can turn horizontal during UI zoom without a viewport resize.
    const tabs = tabRefs.current.general?.parentElement;
    if (!open || !tabs) return;
    const measure = (): void => setWide(getComputedStyle(tabs).display === "flex");
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, [open]);

  useEffect(() => {
    if (open && tab === "data") setDataSeen(true);
  }, [open, tab]);

  const refreshLastExport = (): void => {
    void storage
      .list("exports")
      .then((names) => {
        const backups = names.filter((name) => name.toLowerCase().endsWith(".mquiz")).toSorted();
        setLastExport(backups.at(-1) ?? "");
      })
      .catch(() => setLastExport(""));
  };

  // Storage figures are only read once the Data tab has been shown.
  useEffect(() => {
    if (!open || !dataSeen) return;
    void loadStorageStats(storage)
      .then(setStats)
      .catch(() => setStats(null));
    refreshLastExport();
    void storage
      .info()
      .then(setInfo)
      .catch(() => setInfo(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshLastExport only closes over storage
  }, [open, dataSeen, storage]);

  const selectTab = (id: TabId): void => {
    if (id === tab) return;
    lastTab = id;
    setTab(id);
    setError("");
    setMessage("");
  };

  const onTabKey = (event: ReactKeyEvent<HTMLButtonElement>): void => {
    const at = TABS.findIndex((item) => item.id === tab);
    const step: Record<string, number> = {
      ArrowRight: 1,
      ArrowDown: 1,
      ArrowLeft: -1,
      ArrowUp: -1,
    };
    let next = -1;
    if (event.key in step) next = (at + (step[event.key] ?? 0) + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    const target = TABS[next];
    if (!target) return;
    event.preventDefault();
    selectTab(target.id);
    tabRefs.current[target.id]?.focus();
  };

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
      const { backupParts } = await import("../../services/backup");
      let files = 0;
      let size = 0;
      let parts = 1;
      let skipped: string[] = [];
      let saved = "";
      // One part in memory at a time.
      for await (const backup of backupParts(storage)) {
        ({ parts, skipped } = backup);
        files += backup.files;
        size += backup.size;
        if (native) {
          const path = await saveExportFile(backup.bytes, backup.filename);
          setLastExport(backup.filename);
          saved = path ?? `exports/${backup.filename}`;
        } else downloadBytes(backup.bytes, backup.filename);
      }
      const summary = native
        ? t("settings.savedTo", { path: saved })
        : t("settings.backupDone", {
            files: tn("plural.files", files),
            value: fmtMegabytes(size / 1024 / 1024),
          });
      setMessage(
        [
          summary,
          parts > 1 ? t("settings.backupParts", { count: parts }) : "",
          skipped.length > 0 ? t("settings.backupSkipped", { names: skipped.join(", ") }) : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : t("settings.backupFailed"));
    } finally {
      setBusy("");
    }
  };

  const afterRestore = async (
    result: Awaited<ReturnType<typeof import("../../services/backup").restoreBackup>>,
  ): Promise<void> => {
    await onRestored();
    void loadStorageStats(storage)
      .then(setStats)
      .catch(() => setStats(null));
    void storage
      .info()
      .then(setInfo)
      .catch(() => setInfo(null));
    refreshLastExport();
    setMessage(restoreSummary(result));
  };

  const onRestoreExport = async (): Promise<void> => {
    if (!lastExport) return;
    setBusy("import");
    setError("");
    setMessage("");
    try {
      const { restoreBackup } = await import("../../services/backup");
      // The last export may be one part of several: restore the whole set.
      const set = /^(.*-part)\d+(of(\d+)\.mquiz)$/.exec(lastExport);
      const names = set
        ? Array.from({ length: Number(set[3]) }, (_, index) => `${set[1]}${index + 1}${set[2]}`)
        : [lastExport];
      // All parts must be there before the first one overwrites anything.
      const present = new Set(await storage.list("exports"));
      if (!names.every((name) => present.has(name))) throw new Error(t("settings.backupMissing"));
      for (const [index, name] of names.entries()) {
        const bytes = await storage.readBytes(`exports/${name}`);
        if (!bytes) throw new Error(t("settings.backupMissing"));
        if (index === 0) await onBeforeRestore();
        const result = await restoreBackup(storage, bytes, cloud?.key ?? "local");
        if (index === names.length - 1) await afterRestore(result);
      }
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
      await afterRestore(await backup.restoreBackup(storage, bytes, cloud?.key ?? "local"));
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : t("settings.restoreFailed"));
    } finally {
      setBusy("");
    }
  };

  const colorFields = [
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
  ];

  const shortcuts: [string, string][] = [
    ["F10", t("settings.keyViewer")],
    ["F11", t("settings.keyFullscreen")],
    [t("settings.keySpace"), t("settings.keyReveal")],
    ["1 / 2", t("settings.keyVerdict")],
    ["Esc", t("settings.keyBack")],
    ["Ctrl + S", t("settings.keySave")],
    ["?", t("settings.keyHelp")],
  ];

  return (
    <>
      <dialog
        ref={ref}
        className="dialog settings-dialog"
        aria-labelledby="settings-title"
        {...dismiss}
      >
        <div className="dialog-panel settings-panel">
          <header className="settings-header">
            <h2 id="settings-title" className="dialog-title">
              {t("ui.settings")}
            </h2>
            <LockedHint message={hint} />
            <div className="settings-header-actions">
              <Button
                variant="ghost"
                className="settings-keys-button"
                onClick={() => setKeysOpen(true)}
                aria-keyshortcuts="?"
                aria-label={t("settings.hotkeys")}
                title={t("settings.hotkeys")}
              >
                <kbd aria-hidden="true">?</kbd>
                <span className="settings-keys-label">{t("settings.hotkeys")}</span>
              </Button>
              <Button variant="primary" onClick={onClose}>
                {t("ui.done")}
              </Button>
            </div>
          </header>

          <div className="settings-layout">
            <div
              className="settings-tabs"
              role="tablist"
              aria-orientation={wide ? "vertical" : "horizontal"}
              aria-label={t("settings.tabsLabel")}
              data-testid="settings-tabs"
            >
              {TABS.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  role="tab"
                  id={`settings-tab-${item.id}`}
                  aria-selected={tab === item.id}
                  aria-controls={`settings-panel-${item.id}`}
                  tabIndex={tab === item.id ? 0 : -1}
                  className={`settings-tab ${tab === item.id ? "is-active" : ""}`.trim()}
                  ref={(node) => {
                    tabRefs.current[item.id] = node;
                  }}
                  onClick={() => selectTab(item.id)}
                  onKeyDown={onTabKey}
                >
                  <Icon name={item.icon} size={18} />
                  {item.label()}
                </button>
              ))}
            </div>

            <div className="settings-main">
              <div
                className="settings-pane"
                role="tabpanel"
                id="settings-panel-general"
                aria-labelledby="settings-tab-general"
                tabIndex={0}
                hidden={tab !== "general"}
              >
                <div className="field">
                  <span className="field-label">{t("settings.language")}</span>
                  <Segmented
                    value={settings.language}
                    options={languageOptions}
                    onChange={(value) => onChange({ ...settings, language: value })}
                    label={t("settings.language")}
                    testId="language-segmented"
                  />
                  <span className="field-hint">{t("settings.languageHint")}</span>
                </div>
                <div className="field">
                  <span className="field-label">{t("settings.theme")}</span>
                  <Segmented
                    value={settings.themeMode}
                    options={themeOptions}
                    onChange={(value) => onChange({ ...settings, themeMode: value })}
                    label={t("settings.theme")}
                  />
                </div>
                <Switch
                  checked={settings.reducedMotion}
                  onChange={(value) => onChange({ ...settings, reducedMotion: value })}
                  label={t("settings.reduceMotion")}
                  hint={t("settings.reduceMotionHint")}
                  testId="reduced-motion"
                />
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
              </div>

              <div
                className="settings-pane"
                role="tabpanel"
                id="settings-panel-game"
                aria-labelledby="settings-tab-game"
                tabIndex={0}
                hidden={tab !== "game"}
              >
                <label className="field">
                  <span className="field-label">{t("settings.timer")}</span>
                  <select
                    className="input app-picker"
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
                    className="input app-picker"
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
                    className="input app-picker"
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

                <h3 className="settings-heading">{t("settings.audienceScreen")}</h3>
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
                      className="input app-picker"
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
              </div>

              <div
                className="settings-pane"
                role="tabpanel"
                id="settings-panel-look"
                aria-labelledby="settings-tab-look"
                tabIndex={0}
                hidden={tab !== "look"}
              >
                <label className="field">
                  <span className="field-label">
                    {t("settings.panelOpacity", {
                      percent: Math.round(settings.panelOpacity * 100),
                    })}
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

                <details className="settings-disclosure" data-testid="custom-colors">
                  <summary>{t("settings.customColors")}</summary>
                  <div className="settings-colors">
                    {colorFields.map((field) => (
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
                </details>

                <h3 className="settings-heading">{t("settings.stageBackground")}</h3>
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
              </div>

              <div
                className="settings-pane"
                role="tabpanel"
                id="settings-panel-data"
                aria-labelledby="settings-tab-data"
                tabIndex={0}
                hidden={tab !== "data"}
              >
                <h3 className="settings-heading">{t("settings.backupHeading")}</h3>
                <p className="field-hint">{t("settings.backupAbout")}</p>
                <div className="settings-data-actions">
                  <Button
                    variant="primary"
                    icon="download"
                    onClick={() => void onExport()}
                    disabled={busy !== ""}
                    data-testid="export-backup"
                  >
                    {busy === "export" ? t("settings.saving") : t("settings.downloadBackup")}
                  </Button>
                  <Button
                    variant="secondary"
                    icon="upload"
                    onClick={() => restoreInput.current?.click()}
                    disabled={busy !== ""}
                    data-testid="restore-backup"
                  >
                    {busy === "import" ? t("settings.restoring") : t("settings.restore")}
                  </Button>
                </div>
                {native && lastExport ? (
                  <div className="settings-last-backup">
                    <span className="field-hint">
                      {t("settings.lastBackup", { name: lastExport })}
                    </span>
                    <Button
                      variant="ghost"
                      icon="upload"
                      onClick={() => void onRestoreExport()}
                      disabled={busy !== ""}
                      data-testid="restore-last-export"
                    >
                      {t("settings.restoreLast")}
                    </Button>
                  </div>
                ) : null}
                <p className="field-hint">{t("settings.singleQuizHint")}</p>
                {native ? null : <PersistNotice />}
                {native ? null : (
                  <details
                    className="settings-disclosure field-hint"
                    data-testid="offline-recovery"
                  >
                    <summary>{t("settings.troubleshoot")}</summary>
                    <ol>
                      <li>{t("settings.tipBackup")}</li>
                      <li>{t("settings.tipClose")}</li>
                      <li>{t("settings.tipWorker")}</li>
                      <li>{t("settings.tipAddress")}</li>
                    </ol>
                  </details>
                )}

                <h3 className="settings-heading">{t("settings.storageHeading")}</h3>
                {stats ? (
                  <p className="settings-storage-line">
                    {tn("plural.files", stats.totalFiles)} · {formatBytes(stats.totalBytes)}
                  </p>
                ) : null}
                <details className="settings-disclosure">
                  <summary>{t("settings.details")}</summary>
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
                        <dt>{t("settings.snapshots")}</dt>
                        <dd>
                          {stats.snapshots.files} · {formatBytes(stats.snapshots.bytes)}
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
                  <Button
                    variant="ghost"
                    onClick={() => void loadStorageStats(storage).then(setStats)}
                  >
                    {t("settings.refreshInfo")}
                  </Button>
                </details>
                {native ? (
                  <Button variant="ghost" icon="monitor" onClick={() => void openDataFolder()}>
                    {t("settings.dataFolder")}
                  </Button>
                ) : null}
                {native && info ? (
                  <p className="field-hint settings-path" title={info.root}>
                    {info.portable ? t("settings.portableFolder") : t("settings.userFolder")}:{" "}
                    {info.root}
                  </p>
                ) : null}

                <h3 className="settings-heading settings-danger-heading">
                  {t("settings.dangerHeading")}
                </h3>
                <p className="field-hint">{t("settings.dangerHint")}</p>
                <Button
                  variant="ghost"
                  icon="trash"
                  className="settings-reset"
                  onClick={() => setResetOpen(true)}
                >
                  {t("settings.reset")}
                </Button>
              </div>

              <div className="settings-feedback" aria-live="polite">
                {error ? <p className="field-error">{error}</p> : null}
                {message ? <p className="field-hint settings-ok">{message}</p> : null}
              </div>
            </div>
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
      <dialog
        ref={keysRef}
        className="dialog settings-keys"
        aria-labelledby="settings-keys-title"
        {...keysDismiss}
        onClose={() => setKeysOpen(false)}
      >
        <div className="dialog-panel">
          <h2 id="settings-keys-title" className="dialog-title">
            {t("settings.hotkeys")}
          </h2>
          <dl className="shortcut-list">
            {shortcuts.map(([key, text]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
          <div className="dialog-actions">
            <Button variant="primary" onClick={() => setKeysOpen(false)}>
              {t("ui.close")}
            </Button>
          </div>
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
