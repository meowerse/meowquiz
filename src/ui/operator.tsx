import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StorageAdapter } from "../contracts/storage";
import type { Quiz } from "../contracts/quiz";
import type { VerdictInfo } from "../contracts/session";
import { GameSession } from "../core/session";
import { DEFAULT_SETTINGS, resolveThemeMode, type Settings } from "../core/settings";
import { QuizLibrary, type QuizSummary } from "../services/library";
import { loadWorkspace, sessionQueue, settingsQueue } from "../services/persistence";
import { collectSessionSnapshots } from "../services/snapshot-gc";
import { migrateLegacyData } from "../services/legacy";
import { applyAppearance } from "../services/appearance";
import { readBackgroundBlob } from "../services/backgrounds";
import { quizAppearance, stageLook } from "../core/appearance";
import { setQuestionPlaying, StageBackground } from "./stage-background";
import {
  getWindowGeometry,
  importGodotUserData,
  isMainWindowFullscreen,
  isMainWindowMaximized,
  isMainWindowMinimized,
  isTauri,
  isViewerFullscreen,
  isViewerOpen,
  listMonitors,
  openViewer,
  prefersDark,
  setViewerFullscreen,
  setWindowGeometry,
  toggleFullscreen,
  toggleViewer,
} from "../services/shell";
import { HostLink } from "../sync/host";
import { hasVideo } from "../core/rich-text";
import { useHostVideo } from "./video";
import { completeSignIn, isSignInReturn, type SignInReturn } from "../sync/connected/session";
import { useHostLock } from "../sync/lock";
import { holdVerdict, newVerdict } from "../core/verdict-timer";
import { Button, ConfirmDialog, Notice } from "./components";
import { stageElement, tileElement, transition, verdictElement } from "./motion";
import { BrandMark } from "./icons";
import { Board } from "./screens/board";
import { ArenaEntry } from "./arena-entry";
import { hostAvailable } from "../sync/connected/config";
import { Menu, SettingsDialog } from "./screens/menu";
import { Question } from "./screens/question";
import { Results } from "./screens/results";
import { TeamSetup } from "./screens/team-setup";
import type { Promotion } from "../sync/connected/promotion";
import { VerdictView } from "./screens/verdict";
import { ScoreDialog } from "./score-dialog";
import { TeamDialog } from "./team-dialog";
import { DevicesSheet } from "./devices-sheet";
import { ServicesProvider } from "./services-context";
import { getLanguage, setLanguagePref, t } from "../i18n";
import { useLanguage } from "../i18n/react";
import type { HostProps } from "./library/cloud";
import { HOME, nav, useHistoryLayer, useNavIdle, useRoute } from "./navigation-react";
import { type Route, quizRef } from "./routes";

// The editor is only reached by explicit navigation (screen === "editor"), so it loads on demand.
const Editor = lazy(() => import("./screens/editor").then((m) => ({ default: m.Editor })));

// Cloud library (flag VITE_MQ_LIBRARY, default OFF): its own chunk, compiled out when off. The shell
// owns sign-in state and the sync engine and renders HostApp over the right storage root.
const PublicLibrary = __MQ_PUBLIC__ ? lazy(() => import("./screens/public-library")) : () => null;
const LibraryShell = __MQ_LIBRARY__ ? lazy(() => import("./library/library-shell")) : () => null;

// Connected mode (rooms, sign-in, QR) is its own chunk: the offline app never loads it unless the
// host opens "Connect displays".
const MovedOnlineBanner = __MQ_CONNECTED__
  ? lazy(() =>
      import("./screens/moved-online-banner").then((m) => ({ default: m.MovedOnlineBanner })),
    )
  : () => null;
const ConnectScreen = __MQ_CONNECTED__ ? lazy(() => import("./screens/connect")) : () => null;

let sharedHost: HostLink | null = null;

function sessionHost(): HostLink {
  sharedHost ??= new HostLink();
  return sharedHost;
}

const PRESENTER_KEY = "meowquiz:presenter-mode";

// Per device, like the theme: not part of Settings, so a .mquiz backup never carries it.
function readPresenter(): boolean {
  try {
    return localStorage.getItem(PRESENTER_KEY) === "1";
  } catch {
    return false;
  }
}

function writePresenter(on: boolean): void {
  try {
    localStorage.setItem(PRESENTER_KEY, on ? "1" : "0");
  } catch {
    // storage blocked: the switch still works for this visit
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : t("op.actionFailed");
}

type NoticeState = {
  message: string;
  tone: "info" | "success" | "warning" | "danger";
} | null;

/** Only the tab holding the host lock may host, publish or persist. */
export function OperatorApp({
  storage,
  onRemote,
  startAt,
}: {
  storage: StorageAdapter;
  /** Connected builds: navigate to the /remote control page. */
  onRemote: () => void;
  /** Land on the "go online" page (from /remote's empty state). */
  startAt?: "connect" | undefined;
}) {
  useLanguage();
  const lock = useHostLock();
  if (lock === "held") {
    return __MQ_LIBRARY__ ? (
      <Suspense fallback={null}>
        <LibraryShell
          storage={storage}
          renderHost={(props) => <HostApp {...props} onRemote={onRemote} startAt={startAt} />}
        />
      </Suspense>
    ) : (
      <HostApp storage={storage} onRemote={onRemote} startAt={startAt} />
    );
  }
  if (lock === "pending") return null;
  return (
    <main className="app app-loading" data-testid="host-other-tab">
      <BrandMark size={34} />
      <span className="brand-name">{t("op.openElsewhere")}</span>
      <p>{t("op.openElsewhereHint")}</p>
    </main>
  );
}

function HostApp({
  storage,
  cloud,
  requestSignOut,
  discovery,
  bar,
  otherLibrary,
  initialQuiz,
  onRemote,
  startAt,
}: HostProps & { onRemote: () => void; startAt: "connect" | undefined }) {
  // A bfcache-restored page keeps the lock but its HostLink is dead.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) location.reload();
    };
    globalThis.addEventListener("pageshow", onShow);
    return () => globalThis.removeEventListener("pageshow", onShow);
  }, []);
  const language = useLanguage();
  // Cloud space: stable uid file names, and a save schedules a sync push (spec 2.8).
  const [library] = useState(() => (cloud ? cloud.engine.userLibrary() : new QuizLibrary(storage)));
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [quizzes, setQuizzes] = useState<QuizSummary[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [selectedId, setSelectedId] = useState(initialQuiz ?? "");
  // Pages (library, editor, setup, play) are routes; only the connect screen is a local layer.
  const [screen, setScreen] = useState<"menu" | "connect">("menu");
  const route = useRoute();
  const navIdle = useNavIdle();
  const [leaveAsk, setLeaveAsk] = useState(false);
  useHistoryLayer(screen === "connect", () => setScreen("menu"));
  const [connect, setConnect] = useState<{
    quiz: Quiz | null;
    intent: SignInReturn;
  }>({ quiz: null, intent: null });
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [sheetQuiz, setSheetQuiz] = useState<Quiz | null>(null);
  const [pendingQuiz, setPendingQuiz] = useState<Quiz | null>(null);
  const [session, setSession] = useState<GameSession | null>(null);
  const [savedSession, setSavedSession] = useState<GameSession | null>(null);
  // "Continue online": while a record exists the local save is not offered (never two live copies).
  const [promotion, setPromotion] = useState<Promotion | null>(null);
  const [verdict, setVerdict] = useState<VerdictInfo | null>(null);
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState<NoticeState>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scoresOpen, setScoresOpen] = useState(false);
  const [teamsOpen, setTeamsOpen] = useState(false);
  const [viewerConnected, setViewerConnected] = useState(false);
  const [presenterPref, setPresenterPref] = useState(readPresenter);
  const [, setThemeTick] = useState(0);
  // Ordered, coalescing, stamped saves (services/save-queue.ts); a failure is shown, never hidden.
  // The hashed account key is localStorage-safe and never collides with the device scope or sub.
  const scope = cloud?.key ?? "local";
  const reloadSettingsRef = useRef<() => void>(() => undefined);
  const [queues] = useState(() => {
    const failure = { message: "" };
    const hooks = {
      onError: (error: unknown) => {
        failure.message = t("op.saveFailed", { reason: messageOf(error) });
        setNotice({ message: failure.message, tone: "danger" });
      },
      // Clears only the save-failure notice, never an unrelated error.
      onSaved: () => {
        const mine = failure.message;
        setNotice((current) => (current?.message === mine ? null : current));
      },
    };
    return {
      settings: settingsQueue(storage, scope, {
        ...hooks,
        onSuperseded: () => reloadSettingsRef.current(),
      }),
      session: sessionQueue(storage, hooks, scope),
    };
  });
  const flushSaves = useCallback(
    () =>
      Promise.all([queues.settings.flush(), queues.session.flush()]).then((done) =>
        done.every(Boolean),
      ),
    [queues],
  );
  const maintainSnapshots = useCallback(
    (afterSessionWrite = false): void => {
      const task = afterSessionWrite
        ? queues.session
            .flush()
            .then((saved) => (saved ? collectSessionSnapshots(storage) : undefined))
        : collectSessionSnapshots(storage);
      void task.catch((error: unknown) => {
        if (!import.meta.env.DEV) return;
        // oxlint-disable-next-line no-console -- background snapshot maintenance failure is non-fatal diagnostics
        console.warn("snapshot maintenance failed", error);
      });
    },
    [queues, storage],
  );
  // A page change drains the queues too (nothing waits for an unload).
  const pageName = route.name;
  useEffect(() => {
    void flushSaves();
  }, [pageName, flushSaves]);
  // A hidden or closing page drains the queues (the settings journal covers a write that dies).
  useEffect(() => {
    const onHide = (): void => {
      if (document.visibilityState !== "visible") void flushSaves();
    };
    document.addEventListener("visibilitychange", onHide);
    globalThis.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      globalThis.removeEventListener("pagehide", onHide);
    };
  }, [flushSaves]);
  const viewerOpening = useRef(false);
  const openProjectorRef = useRef<() => void>(() => undefined);
  const sessionRef = useRef<GameSession | null>(null);
  sessionRef.current = session;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const geometryApplied = useRef(false);
  // The tile of the question in play: the morph target when the board comes back.
  const lastTile = useRef<[number, number] | null>(null);
  const dialogsOpen = useRef(false);
  dialogsOpen.current = settingsOpen || scoresOpen || teamsOpen || leaveAsk;
  const viewerRef = useRef(viewerConnected);
  viewerRef.current = viewerConnected;

  const theme = resolveThemeMode(settings.themeMode, prefersDark());
  const bump = (): void => setVersion((current) => current + 1);
  // Only without a projector: with one connected the host needs the private cockpit.
  const presenter = presenterPref && !viewerConnected && session !== null;
  const refocusToggle = useRef(false);
  // The switch is a different element in each mode, so keep keyboard focus on it.
  useEffect(() => {
    if (!refocusToggle.current) return;
    refocusToggle.current = false;
    document.querySelector<HTMLElement>("[data-testid=presenter-toggle]")?.focus();
  }, [presenter]);

  const refreshGeneration = useRef(0);
  const refreshQuizzes = useCallback(async (): Promise<void> => {
    const generation = ++refreshGeneration.current;
    try {
      const list = await library.list();
      if (generation !== refreshGeneration.current) return;
      setQuizzes(list);
      setSelectedId((current) =>
        list.some((q) => q.id === current) ? current : (list[0]?.id ?? ""),
      );
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  }, [library]);

  // A rename in the editor or another tab retargets the stored checkpoint; refresh the menu copy.
  const refreshSavedSession = useCallback(async (): Promise<void> => {
    try {
      const workspace = await loadWorkspace(storage, scope, cloud?.sub);
      if (!sessionRef.current) setSavedSession(workspace.session);
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  }, [storage, scope, cloud?.sub]);

  // Summaries and validation messages are built as text at list time.
  const listedLanguage = useRef(language);
  useEffect(() => {
    if (!ready || listedLanguage.current === language) return;
    listedLanguage.current = language;
    void refreshQuizzes();
  }, [language, ready, refreshQuizzes]);

  // A finished background sync may have pulled, removed or conflict-copied quizzes: re-list.
  const syncedAt = cloud ? `${cloud.status}:${cloud.pending}` : "";
  useEffect(() => {
    if (ready && syncedAt.startsWith("idle")) void refreshQuizzes();
  }, [ready, syncedAt, refreshQuizzes]);

  useEffect(() => {
    let active = true;
    setReady(false);
    setLoadError(null);
    void (async () => {
      try {
        // One-time Godot import runs before the demo seed, so a migrated quiz
        // means the built-in demo is not created at all.
        const godot = await importGodotUserData();
        const migration = await migrateLegacyData(storage);
        // Settings first: the saved language decides which demo set is seeded.
        const workspace = await loadWorkspace(storage, scope, cloud?.sub);
        if (!active) return;
        queues.settings.seed(workspace.stamps.settings);
        queues.session.seed(workspace.stamps.session);
        setLanguagePref(workspace.settings.language);
        // A cloud space is never seeded: every device would mint its own demo uid and sync a duplicate.
        const list = cloud ? await library.list() : await library.ensureDemo();
        if (!active) return;
        setQuizzes(list);
        setSettings(workspace.settings);
        const moved = __MQ_CONNECTED__
          ? await import("../sync/connected/promotion").then((m) => m.readPromotion(storage))
          : null;
        if (!active) return;
        setPromotion(moved);
        // Reload (or Back from /remote) on /play: restore the saved game, or go home if none.
        const restored = moved ? null : workspace.session;
        if (nav.route().name === "play") {
          if (restored) {
            nav.anchor(HOME);
            // Install before exposing the restored game, including its first post-reload frame.
            if (!restored.isFinished())
              nav.setGuard(
                () => true,
                () => setLeaveAsk(true),
              );
            setSession(restored);
            setSavedSession(null);
            bump();
          } else {
            nav.replace(HOME);
            setSavedSession(null);
          }
        } else setSavedSession(restored);
        const totalImported = migration.imported.length + (godot?.quizzes ?? 0);
        if (migration.conflicts.length > 0) {
          setNotice({
            message: t("op.legacyConflicts", { count: migration.conflicts.length }),
            tone: "warning",
          });
        } else if (totalImported > 0) {
          setNotice({
            message: t("op.legacyImported", { totalImported }),
            tone: "success",
          });
        } else if (migration.settings || godot?.settings) {
          setNotice({ message: t("op.legacySettings"), tone: "info" });
        }
        setSelectedId((current) => {
          if (current && list.some((q) => q.id === current)) return current;
          const fromSettings = list.find((item) => item.id === workspace.settings.lastQuizId);
          return fromSettings?.id ?? list[0]?.id ?? "";
        });
        setReady(true);
        // References (workspace, library) are loaded before maintenance may collect snapshots.
        maintainSnapshots();
      } catch (error) {
        // Never fall through with DEFAULT_SETTINGS: that would let later saves overwrite disk.
        if (active) setLoadError(messageOf(error));
      }
    })();
    return () => {
      active = false;
    };
  }, [library, storage, scope, cloud?.sub, loadAttempt, maintainSnapshots]);

  const video = useHostVideo(
    `${session?.sessionId}:${session?.open?.themeIndex}:${session?.open?.questionIndex}:${session?.reveal}:${Boolean(verdict)}`,
    viewerConnected,
  );
  const videoReport = useRef(video.report);
  videoReport.current = video.report;
  useEffect(() => {
    const host = sessionHost();
    host.setVideoListener((slot, event) => videoReport.current(slot, event));
    return () => host.setVideoListener(null);
  }, []);
  const questionPlaying = video.cue?.playing === true;
  useEffect(() => setQuestionPlaying(questionPlaying), [questionPlaying]);
  // A quiz is edited outside a game, so the session object identifies its content.
  // Themes only: a silent background video must not ask the projector for sound.
  const quizHasVideo = useMemo(() => hasVideo(session?.quiz.themes), [session]);
  const playLook = stageLook(settings, theme, session?.quiz ?? null);
  const look = stageLook(
    settings,
    theme,
    session?.quiz ?? (route.name === "setup" ? pendingQuiz : null),
  );

  useEffect(() => {
    if (!ready) return;
    sessionHost().publish(
      session,
      {
        themeMode: playLook.themeMode,
        backgroundImage: playLook.background,
        backgroundDim: playLook.backgroundDim,
        backgroundColor: playLook.backgroundColor,
        accentColor: playLook.accentColor,
        focusColor: playLook.focusColor,
        panelOpacity: playLook.panelOpacity,
        presenterScale: settings.presenterScale,
        reducedMotion: settings.reducedMotion,
        language: getLanguage(),
      },
      verdict,
      { has: quizHasVideo, cue: video.live },
    );
  }, [
    session,
    video.cue,
    quizHasVideo,
    version,
    verdict,
    playLook.themeMode,
    playLook.background,
    playLook.backgroundDim,
    playLook.backgroundColor,
    playLook.accentColor,
    playLook.focusColor,
    playLook.panelOpacity,
    settings.presenterScale,
    settings.reducedMotion,
    language,
    ready,
  ]);

  useEffect(() => {
    if (ready && session) queues.session.save(session);
  }, [ready, session, version, queues]);

  useEffect(() => {
    applyAppearance(
      {
        themeMode: look.themeMode,
        backgroundColor: look.backgroundColor,
        accentColor: look.accentColor,
        focusColor: look.focusColor,
        panelOpacity: look.panelOpacity,
      },
      // A quiz's colours never become the next start's first paint.
      !look.fromQuiz,
      settings.themeMode,
    );
    document.documentElement.dataset.reducedMotion = settings.reducedMotion ? "true" : "false";
    document.documentElement.style.setProperty("--ui-scale", String(settings.uiScale));
  }, [
    look.themeMode,
    look.fromQuiz,
    look.backgroundColor,
    look.accentColor,
    look.focusColor,
    look.panelOpacity,
    settings.themeMode,
    settings.uiScale,
    settings.reducedMotion,
  ]);

  useEffect(() => {
    const query = globalThis.matchMedia("(prefers-color-scheme: dark)");
    const handler = (): void => setThemeTick((tick) => tick + 1);
    query.addEventListener("change", handler);
    return () => query.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    const host = sessionHost();
    host.setViewerListener(setViewerConnected);
    return () => host.setViewerListener(null);
  }, []);

  // Native windows can be closed without a pagehide in every WebView2 build;
  // a cheap poll keeps the split/cockpit switch honest.
  useEffect(() => {
    if (!isTauri()) return undefined;
    let active = true;
    const timer = globalThis.setInterval(() => {
      void (async () => {
        const open = await isViewerOpen();
        if (!active) return;
        // The native window is authoritative on Windows: BroadcastChannel may
        // not deliver viewer->host pings across separate WebView2 windows.
        setViewerConnected(open);
        if (!open) return;
        const monitors = await listMonitors();
        // Unplugging the second display must not leave the projector covering
        // the operator on a single screen.
        if (active && monitors.length === 1 && (await isViewerFullscreen())) {
          await setViewerFullscreen(false);
        }
      })();
    }, 2500);
    return () => {
      active = false;
      globalThis.clearInterval(timer);
    };
  }, []);

  // Window geometry is owned by the OS while running; persist it so a portable
  // copy opens on the same monitor, and restore it once after settings load.
  useEffect(() => {
    if (!ready || !isTauri() || geometryApplied.current) return;
    geometryApplied.current = true;
    const current = settingsRef.current;
    void setWindowGeometry({
      width: current.windowWidth,
      height: current.windowHeight,
      x: current.windowX,
      y: current.windowY,
    }).catch(() => undefined);
  }, [ready]);

  useEffect(() => {
    if (!ready || !isTauri()) return undefined;
    let active = true;
    let last = "";
    const timer = globalThis.setInterval(() => {
      void (async () => {
        if (await isMainWindowFullscreen()) return;
        if (await isMainWindowMaximized()) return;
        if (await isMainWindowMinimized()) return;
        const geometry = await getWindowGeometry();
        if (!active || !geometry) return;
        const key = `${geometry.width}x${geometry.height}@${geometry.x},${geometry.y}`;
        if (key === last) return;
        last = key;
        const current = settingsRef.current;
        if (
          current.windowWidth === geometry.width &&
          current.windowHeight === geometry.height &&
          current.windowX === geometry.x &&
          current.windowY === geometry.y
        ) {
          return;
        }
        const next: Settings = {
          ...current,
          windowWidth: geometry.width,
          windowHeight: geometry.height,
          windowX: geometry.x,
          windowY: geometry.y,
        };
        setSettings(next);
        queues.settings.save(next);
      })();
    }, 2000);
    return () => {
      active = false;
      globalThis.clearInterval(timer);
    };
  }, [ready, queues]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "F11" || (event.altKey && event.key === "Enter")) {
        event.preventDefault();
        void toggleFullscreen().catch((error: unknown) => {
          setNotice({ message: messageOf(error), tone: "danger" });
        });
      } else if (event.key === "F10") {
        event.preventDefault();
        openProjectorRef.current();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.verdictBar = verdict ? "true" : "false";
  }, [verdict]);

  const tileOf = (): HTMLElement | null =>
    lastTile.current ? tileElement(lastTile.current[0], lastTile.current[1]) : null;

  /** Leaves the verdict, collapsing the full-screen result into the tile it came from. */
  const dismissVerdict = useCallback((): void => {
    if (viewerRef.current) {
      setVerdict(null);
      return;
    }
    transition(() => setVerdict(null), {
      from: verdictElement(),
      to: () => (lastTile.current ? tileElement(lastTile.current[0], lastTile.current[1]) : null),
    });
  }, []);

  // Auto-return: the host clock owns the verdict countdown unless a room does (rooms/ commands).
  const returnAt = verdict?.returnAt ?? null;
  useEffect(() => {
    if (returnAt === null) return undefined;
    const fire = (): void => {
      // Never yank the board away from an open dialog: the countdown just stops.
      if (dialogsOpen.current) setVerdict((current) => (current ? holdVerdict(current) : null));
      else dismissVerdict();
    };
    const id = globalThis.setTimeout(fire, Math.max(0, returnAt - Date.now()));
    // Any host interaction wins over the countdown (the buttons act on their own).
    // Its own buttons already act (and must not re-render under the pointer mid-click).
    const hold = (event: Event): void => {
      const target = event.target as HTMLElement | null;
      if (event.type === "pointerdown" && target?.closest(".verdict-screen, .verdict-bar")) return;
      if (event.type === "keydown") {
        const key = (event as KeyboardEvent).key;
        // Only keys that mean "I am operating": not navigation, modifiers or F-keys.
        if (/^(Enter| |Escape|Tab|Shift|Control|Alt|Meta|AltGraph|F\d+)$/.test(key)) return;
      }
      setVerdict((current) => (current ? holdVerdict(current) : null));
    };
    globalThis.addEventListener("pointerdown", hold, true);
    globalThis.addEventListener("keydown", hold, true);
    return () => {
      globalThis.clearTimeout(id);
      globalThis.removeEventListener("pointerdown", hold, true);
      globalThis.removeEventListener("keydown", hold, true);
    };
  }, [returnAt, dismissVerdict]);

  const updateSettings = (next: Settings): void => {
    if (!ready) return;
    if (next.language !== settingsRef.current.language) setLanguagePref(next.language);
    setSettings(next);
    queues.settings.save(next);
  };

  // Fullscreen/monitor changes from Settings apply to an already open projector,
  // without re-applying (and flashing) when a viewer merely connects.
  const lastProjectorSettings = useRef({
    fullscreen: settings.presenterFullscreen,
    monitor: settings.presenterMonitor,
  });
  useEffect(() => {
    const previous = lastProjectorSettings.current;
    const changed =
      previous.fullscreen !== settings.presenterFullscreen ||
      previous.monitor !== settings.presenterMonitor;
    lastProjectorSettings.current = {
      fullscreen: settings.presenterFullscreen,
      monitor: settings.presenterMonitor,
    };
    if (!changed || !viewerConnected || !isTauri()) return;
    void openViewer({
      fullscreen: settings.presenterFullscreen,
      monitor: settings.presenterMonitor,
    }).catch((error: unknown) => setNotice({ message: messageOf(error), tone: "danger" }));
  }, [settings.presenterFullscreen, settings.presenterMonitor, viewerConnected]);

  /** Re-reads everything after a backup restore (or a manual data change). */
  const reloadWorkspace = async (): Promise<void> => {
    // A restored backup may contain legacy quiz files/aliases: migrate before listing.
    const migration = await migrateLegacyData(storage);
    const [workspace, list] = await Promise.all([
      loadWorkspace(storage, scope, cloud?.sub),
      library.list(),
    ]);
    queues.settings.seed(workspace.stamps.settings);
    queues.session.seed(workspace.stamps.session);
    setLanguagePref(workspace.settings.language);
    setSettings(workspace.settings);
    setSavedSession(workspace.session);
    setQuizzes(list);
    setSelectedId((current) =>
      list.some((quiz) => quiz.id === current) ? current : (list[0]?.id ?? ""),
    );
    maintainSnapshots();
    // Do not bump here: a live session must not immediately overwrite the
    // restored session.json before the host restarts.
    setNotice(
      migration.conflicts.length > 0
        ? {
            message: t("op.restoreConflicts", { count: migration.conflicts.length }),
            tone: "warning",
          }
        : { message: t("op.dataRestored"), tone: "success" },
    );
  };

  // Another tab wrote newer settings: show what is on disk, never a value that is not.
  reloadSettingsRef.current = () => {
    void loadWorkspace(storage, scope, cloud?.sub).then(
      (workspace) => {
        queues.settings.seed(workspace.stamps.settings);
        setLanguagePref(workspace.settings.language);
        setSettings(workspace.settings);
        setNotice({ message: t("op.changedElsewhere"), tone: "info" });
      },
      (error: unknown) => {
        setNotice({ message: messageOf(error), tone: "danger" });
      },
    );
  };

  /** The promotion record changed: a record hides the local game; none brings the save back. */
  const refreshPromotion = async (): Promise<void> => {
    try {
      const { readPromotion } = await import("../sync/connected/promotion");
      const [moved, workspace] = await Promise.all([
        readPromotion(storage),
        loadWorkspace(storage, scope, cloud?.sub),
      ]);
      setPromotion(moved);
      if (moved) setSession(null);
      // The ref, not the render closure: a game started meanwhile must not be shadowed by the old save.
      setSavedSession(moved || sessionRef.current ? null : workspace.session);
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  };

  /** A new game over a promotion: blocked while pending; a transferred one is forked after a confirm. */
  const [publicGame, setPublicGame] = useState<Quiz | null>(null);
  const [forkAsk, setForkAsk] = useState(false);

  const startGame = async (confirmedFork = false, opened?: Quiz): Promise<void> => {
    if (promotion?.state === "pending") {
      setNotice({ message: t("promo.startBlocked"), tone: "danger" });
      return;
    }
    if (opened && !confirmedFork && (promotion || (savedSession && !savedSession.isFinished()))) {
      setPublicGame(opened);
      return;
    }
    if (promotion && !confirmedFork) {
      setForkAsk(true);
      return;
    }
    if (promotion) {
      const { forkLocally } = await import("../sync/connected/promotion");
      await forkLocally(storage);
      setPromotion(null);
    }
    if (opened) {
      setPendingQuiz(opened);
      nav.push({ name: "setup" });
      return;
    }
    const summary = quizzes.find((quiz) => quiz.id === selectedId);
    if (!summary?.playable) {
      setNotice({ message: t("op.finishQuizFirst"), tone: "danger" });
      return;
    }
    try {
      const quiz = await library.load(selectedId);
      if (!quiz) {
        setNotice({ message: t("err.quizNotFound"), tone: "danger" });
        return;
      }
      setPendingQuiz(quiz);
      nav.push({ name: "setup" });
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  };

  const beginGame = (names: string[]): void => {
    if (!pendingQuiz) return;
    const next = GameSession.create(pendingQuiz, names);
    setSession(next);
    setSavedSession(null);
    setVerdict(null);
    setPendingQuiz(null);
    // The setup page is replaced, not left behind: Back from the game never lands on a stale setup.
    nav.replace({ name: "play" });
    bump();
    updateSettings({ ...settings, lastQuizId: next.quiz.id, teamCount: names.length });
  };

  /** The game stays on disk and offered on the menu; used by every way of leaving /play. */
  const leaveGame = (): void => {
    if (session) setSavedSession(session);
    setSession(null);
    setVerdict(null);
    setScoresOpen(false);
    setTeamsOpen(false);
    bump();
  };

  const toMenuAndClear = (): void => {
    setSession(null);
    setSavedSession(null);
    setVerdict(null);
    bump();
    queues.session.save(null);
    maintainSnapshots(true);
    nav.back(HOME);
  };

  // The route is the source of truth for the page: keep state consistent with it once settled.
  useEffect(() => {
    if (!ready || !navIdle) return;
    if (route.name !== "setup" && pendingQuiz) setPendingQuiz(null);
    else if (route.name === "setup" && !pendingQuiz) nav.replace(HOME);
    else if (route.name === "play" && !session) nav.replace(HOME);
    else if (route.name !== "play" && session) leaveGame();
    else if (
      route.name === "arena" &&
      (!__MQ_ARENA__ || (route.ref === "host" && !hostAvailable()))
    )
      nav.replace(HOME);
    else if (route.name === "discover" && !__MQ_PUBLIC__) nav.replace(HOME);
    else if (route.name === "remote" && !__MQ_CONNECTED__) nav.replace(HOME);
  });

  // A running game asks before browser Back leaves it; Back never changes game progress.
  const running = session !== null && route.name === "play" && session.stage !== "results";
  useEffect(() => {
    if (!running) return undefined;
    nav.setGuard(
      () => true,
      () => setLeaveAsk(true),
    );
    return () => nav.setGuard(null);
  }, [running]);

  const restart = (): void => {
    if (!session) return;
    setSession(session.restarted());
    setVerdict(null);
    bump();
  };

  const resolveQuestion = (correct: boolean): void => {
    if (!session || !session.open) return;
    const teamName = session.currentTeam?.name ?? "";
    const from = stageElement();
    // Docked beside a projector the board is already there: the stage collapses into its tile.
    const hero = viewerConnected ? { from, to: tileOf } : {};
    transition(() => {
      const awarded = session.resolve(correct);
      setVerdict(
        newVerdict({ correct, awarded, teamName }, settings.verdictAutoReturn, Date.now()),
      );
      bump();
    }, hero);
  };

  const openProjector = (): void => {
    if (viewerOpening.current) return;
    viewerOpening.current = true;
    void toggleViewer({
      fullscreen: settings.presenterFullscreen,
      monitor: settings.presenterMonitor,
    })
      .then((open) => setViewerConnected(open))
      .catch((error: unknown) => setNotice({ message: messageOf(error), tone: "danger" }))
      .finally(() => {
        viewerOpening.current = false;
      });
  };
  openProjectorRef.current = openProjector;
  // Connected builds: one entry for every screen and phone; offline builds keep the bare projector.
  const devicesEntry = __MQ_CONNECTED__ ? (): void => setDevicesOpen(true) : openProjector;

  const openConnect = async (intent: SignInReturn = null): Promise<void> => {
    const id = intent && typeof intent === "object" ? (intent.quizId ?? selectedId) : selectedId;
    setConnect({ quiz: id ? await library.load(id) : null, intent });
    setScreen("connect");
  };

  // Back from Meowerse sign-in: finish it (the only network use at startup, and only when we
  // started a sign-in ourselves) and reopen the connect screen.
  useEffect(() => {
    if (!__MQ_CONNECTED__ || !isSignInReturn()) return;
    void completeSignIn(storage).then(async (outcome) => {
      if (outcome) await openConnect(outcome);
    });
  }, []);

  // /remote -> "set up a game": land on the go-online page once the library is ready.
  useEffect(() => {
    if (__MQ_CONNECTED__ && startAt === "connect" && ready) void openConnect();
  }, [ready]);

  // The sheet offers a fresh online game from the selected quiz when no game is running.
  useEffect(() => {
    if (!__MQ_CONNECTED__ || !devicesOpen || session || !selectedId) return;
    let live = true;
    library.load(selectedId).then(
      (quiz) => live && setSheetQuiz(quiz),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [devicesOpen, session, selectedId, library]);

  if (!ready) {
    return (
      <main className="app app-loading">
        <BrandMark size={34} />
        <span className="brand-name">MeowQuiz</span>
        {loadError ? (
          <>
            <p role="alert" data-testid="load-error">
              {t("op.loadFailed", { reason: loadError })}
            </p>
            <Button
              variant="primary"
              data-testid="load-retry"
              onClick={() => setLoadAttempt((attempt) => attempt + 1)}
            >
              {t("pub.retry")}
            </Button>
          </>
        ) : null}
      </main>
    );
  }

  const stage = session?.stage ?? "board";
  const togglePresenter = (): void => {
    refocusToggle.current = true;
    const next = !presenterPref;
    setPresenterPref(next);
    writePresenter(next);
  };

  return (
    <ServicesProvider storage={storage} cloud={cloud} requestSignOut={requestSignOut}>
      <StageBackground
        storage={storage}
        source={look.background}
        dim={look.backgroundDim}
        still={settings.reducedMotion || viewerConnected || questionPlaying}
      />
      <Notice
        message={notice?.message ?? ""}
        tone={notice?.tone ?? "info"}
        {...(notice ? { onDismiss: () => setNotice(null) } : {})}
      />

      {__MQ_ARENA__ && hostAvailable() && route.name === "arena" && route.ref === "host" ? (
        <ServicesProvider storage={cloud && otherLibrary ? otherLibrary.storage : storage}>
          <ArenaEntry mode="host" library={library} selectedId={selectedId} />
        </ServicesProvider>
      ) : __MQ_PUBLIC__ && route.name === "discover" && discovery ? (
        <Suspense fallback={null}>
          <PublicLibrary
            {...discovery}
            initialPid={new URLSearchParams(location.search).get("p") ?? ""}
            onClose={() => {
              void refreshQuizzes();
              nav.back(HOME);
            }}
            onPlay={(quiz) => {
              if (nav.route() === route) void startGame(false, quiz);
            }}
          />
        </Suspense>
      ) : route.name === "library" || route.name === "editor" ? (
        <Suspense fallback={null}>
          <Editor
            appLook={{
              look: {
                themeMode: theme,
                backgroundColor: settings.backgroundColor,
                accentColor: settings.accentColor,
                focusColor: settings.focusColor,
                panelOpacity: settings.panelOpacity,
                background: settings.backgroundImage,
                backgroundDim: settings.backgroundDim,
              },
              readBackground: () => readBackgroundBlob(storage, settings.backgroundImage),
            }}
            initialRef={route.name === "editor" ? (route.ref ?? null) : null}
            onRoute={(id) => {
              // An unchanged route must not replace: that would close unrelated open dialogs.
              const next: Route = id ? { name: "editor", ref: quizRef(id) } : { name: "library" };
              if (next.name !== route.name || (next.name === "editor" && next.ref !== route.ref))
                nav.replace(next);
            }}
            onUnknown={() => {
              nav.replace({ name: "library" });
              setNotice({ message: t("nav.unknownQuiz"), tone: "info" });
            }}
            onClose={() => {
              // a deep-linked quiz closes to the library list; the list itself closes home
              nav.back(route.name === "editor" ? { name: "library" } : HOME);
              void refreshQuizzes();
              void refreshSavedSession();
            }}
          />
        </Suspense>
      ) : __MQ_CONNECTED__ && screen === "connect" ? (
        <Suspense fallback={null}>
          <ConnectScreen
            quiz={connect.quiz}
            game={session ?? (savedSession && !savedSession.isFinished() ? savedSession : null)}
            teamCount={settings.teamCount}
            intent={connect.intent}
            onBack={() => setScreen("menu")}
            onOnline={onRemote}
            onPromotion={() => void refreshPromotion()}
          />
        </Suspense>
      ) : route.name === "setup" && pendingQuiz ? (
        <TeamSetup
          quizTitle={pendingQuiz.title}
          teamCount={settings.teamCount}
          {...(quizAppearance(pendingQuiz)
            ? {
                quizLook: {
                  on: settings.quizAppearance,
                  onChange: (on: boolean) => updateSettings({ ...settings, quizAppearance: on }),
                },
              }
            : {})}
          onBack={() => {
            setPendingQuiz(null);
            nav.back(HOME);
          }}
          onStart={beginGame}
        />
      ) : session && route.name === "play" ? (
        stage === "question" ? (
          <Question
            session={session}
            video={video}
            viewerConnected={viewerConnected}
            presenter={presenter}
            onPresenter={togglePresenter}
            timerSeconds={settings.timerSeconds}
            onTimerStart={() => {
              session.startTimer(settings.timerSeconds);
              bump();
            }}
            onTimerPause={() => {
              session.pauseTimer();
              bump();
            }}
            onTimerResume={() => {
              session.resumeTimer();
              bump();
            }}
            onTimerReset={() => {
              session.resetTimer();
              bump();
            }}
            onTimerTick={bump}
            onReveal={() => {
              session.revealAnswer();
              bump();
            }}
            onPick={(index) => {
              session.pickOption(index);
              bump();
            }}
            onToggle={(index) => {
              session.toggleOption(index);
              bump();
            }}
            onResolve={resolveQuestion}
            onCancel={() => {
              transition(
                () => {
                  session.cancelQuestion();
                  bump();
                },
                { from: stageElement(), to: tileOf },
              );
            }}
            onOpenViewer={devicesEntry}
          />
        ) : stage === "results" ? (
          <Results
            session={session}
            onRestart={restart}
            onMenu={toMenuAndClear}
            onOpenViewer={devicesEntry}
            onScores={() => setScoresOpen(true)}
            onTeams={() => setTeamsOpen(true)}
            presenter={presenter}
            onPresenter={togglePresenter}
          />
        ) : (
          <Board
            session={session}
            viewerConnected={viewerConnected}
            presenter={presenter}
            onPresenter={togglePresenter}
            onOpen={(themeIndex, questionIndex) => {
              lastTile.current = [themeIndex, questionIndex];
              transition(
                () => {
                  setVerdict(null);
                  // Autostart only for a configured timer; the host still reads first.
                  if (
                    session.openQuestion(themeIndex, questionIndex) &&
                    // The clock must not run over a video the host has not played yet.
                    !hasVideo(session.currentQuestion) &&
                    settings.timerSeconds > 0 &&
                    settings.timerAutoDelay > 0
                  ) {
                    session.armTimer(settings.timerSeconds, settings.timerAutoDelay * 1000);
                  }
                  bump();
                },
                { from: tileElement(themeIndex, questionIndex), to: stageElement },
              );
            }}
            onUndo={() => {
              setVerdict(null);
              session.undoLastResolution();
              bump();
            }}
            onSetTurn={(teamId) => {
              session.setCurrentTeam(teamId);
              bump();
            }}
            onAdjustScore={(teamId, delta) => {
              session.adjustTeamScore(teamId, delta);
              bump();
            }}
            onMenu={() => setLeaveAsk(true)}
            onOpenViewer={devicesEntry}
            onSettings={() => setSettingsOpen(true)}
            onScores={() => setScoresOpen(true)}
            onTeams={() => setTeamsOpen(true)}
            onFullscreen={() => {
              void toggleFullscreen().catch((error: unknown) =>
                setNotice({ message: messageOf(error), tone: "danger" }),
              );
            }}
          />
        )
      ) : (
        <>
          {__MQ_CONNECTED__ && promotion ? (
            <Suspense fallback={null}>
              <MovedOnlineBanner
                storage={storage}
                promotion={promotion}
                onOpenOnline={onRemote}
                onChanged={() => void refreshPromotion()}
              />
            </Suspense>
          ) : null}
          <Menu
            account={bar}
            otherLibrary={otherLibrary}
            inCloud={Boolean(cloud)}
            quizzes={quizzes}
            selectedId={selectedId}
            onSelect={setSelectedId}
            teamCount={settings.teamCount}
            onTeamCount={(count) => updateSettings({ ...settings, teamCount: count })}
            onStart={() => void startGame()}
            onEditor={() => {
              // The menu shows the first quiz while nothing is selected yet (cloud lists fill late).
              const target = quizzes.some((quiz) => quiz.id === selectedId)
                ? selectedId
                : (quizzes[0]?.id ?? "");
              nav.push(target ? { name: "editor", ref: quizRef(target) } : { name: "library" });
            }}
            onOpenViewer={devicesEntry}
            viewerConnected={viewerConnected}
            resume={
              savedSession && !savedSession.isFinished()
                ? {
                    title: savedSession.quiz.title,
                    answered: savedSession.answeredCount,
                    total: savedSession.totalQuestions,
                  }
                : null
            }
            onResume={() => {
              if (!savedSession) return;
              void loadWorkspace(storage, scope, cloud?.sub).then(
                (workspace) => {
                  const current = workspace.session;
                  if (!current) {
                    setSavedSession(null);
                    return;
                  }
                  setSession(current);
                  setSavedSession(null);
                  nav.push({ name: "play" });
                  bump();
                },
                (error: unknown) => {
                  // Never open stale disk state over a newer journal that failed to replay.
                  setNotice({ message: messageOf(error), tone: "danger" });
                },
              );
            }}
            // Finish: results screen, scores kept (saved again by the session effect).
            onFinish={() => {
              if (!savedSession) return;
              savedSession.finishEarly();
              setSession(savedSession);
              setSavedSession(null);
              nav.push({ name: "play" });
              bump();
            }}
            // Delete: session.json only; quizzes, media and settings are never touched.
            onDelete={() => {
              setSavedSession(null);
              queues.session.save(null);
              maintainSnapshots(true);
            }}
            onSettings={() => setSettingsOpen(true)}
            onFullscreen={() => {
              void toggleFullscreen().catch((error: unknown) =>
                setNotice({ message: messageOf(error), tone: "danger" }),
              );
            }}
          />
        </>
      )}

      {verdict && session ? (
        // Without a projector this screen IS the audience's screen: show the
        // full-screen result they would have seen, not the cockpit's docked bar.
        <VerdictView
          verdict={verdict}
          docked={viewerConnected}
          onContinue={dismissVerdict}
          onHold={() => setVerdict((current) => (current ? holdVerdict(current) : null))}
          {...(session.canUndo()
            ? {
                onUndo: () => {
                  session.undoLastResolution();
                  setVerdict(null);
                  bump();
                },
              }
            : {})}
        />
      ) : null}

      {__MQ_CONNECTED__ ? (
        <DevicesSheet
          open={devicesOpen}
          onClose={() => setDevicesOpen(false)}
          viewerConnected={viewerConnected}
          onToggleProjector={openProjector}
          quiz={session?.quiz ?? sheetQuiz}
          game={session}
          teamCount={settings.teamCount}
          onPromotion={() => void refreshPromotion()}
          onOnline={() => {
            setDevicesOpen(false);
            onRemote();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={forkAsk || publicGame !== null}
        tone="primary"
        title={t(promotion ? "promo.newConfirm.title" : "menu.startNewTitle")}
        message={t(promotion ? "promo.newConfirm.message" : "menu.startNewBody")}
        confirmLabel={t("menu.newGame")}
        onCancel={() => {
          setForkAsk(false);
          setPublicGame(null);
        }}
        onConfirm={() => {
          setForkAsk(false);
          setPublicGame(null);
          void startGame(true, publicGame ?? undefined);
        }}
      />

      <ConfirmDialog
        open={leaveAsk}
        tone="primary"
        title={t("nav.leaveGame.title")}
        message={t("nav.leaveGame.message")}
        confirmLabel={t("nav.leaveGame.save")}
        cancelLabel={t("nav.leaveGame.keep")}
        onCancel={() => setLeaveAsk(false)}
        onConfirm={() => {
          setLeaveAsk(false);
          // A failed write keeps the player in the game; the save-failure notice says why.
          void flushSaves().then((saved) => {
            if (saved) nav.back(HOME);
          });
        }}
      />

      <TeamDialog
        open={teamsOpen && session !== null}
        teams={session?.teams ?? []}
        currentTeamId={session?.currentTeamId ?? null}
        hasHistory={(teamId) => session?.hasTeamHistory(teamId) ?? false}
        onAdd={(name) => {
          if (!session) return;
          session.addTeam(name);
          bump();
        }}
        onRename={(teamId, name) => {
          if (!session) return;
          session.renameTeam(teamId, name);
          bump();
        }}
        onColor={(teamId, colorIndex) => {
          if (!session) return;
          session.setTeamColor(teamId, colorIndex);
          bump();
        }}
        onMove={(teamId, direction) => {
          if (!session) return;
          session.moveTeam(teamId, direction);
          bump();
        }}
        onAdjustScore={(teamId, delta) => {
          if (!session) return;
          session.adjustTeamScore(teamId, delta);
          if (session.isFinished()) setVerdict(null);
          bump();
        }}
        onRemove={(teamId) => {
          if (!session) return;
          session.removeTeam(teamId);
          bump();
        }}
        onArchive={(teamId) => {
          if (!session) return;
          session.archiveTeam(teamId);
          bump();
        }}
        onRestore={(teamId) => {
          if (!session) return;
          session.restoreTeam(teamId);
          bump();
        }}
        onClose={() => setTeamsOpen(false)}
      />

      <ScoreDialog
        open={scoresOpen}
        session={session}
        onChange={() => {
          if (session?.isFinished()) setVerdict(null);
          bump();
        }}
        onClose={() => setScoresOpen(false)}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        theme={theme}
        viewerConnected={viewerConnected}
        onChange={updateSettings}
        onToggleViewer={openProjector}
        onRestored={reloadWorkspace}
        onBeforeRestore={async () => void (await flushSaves())}
        onFlush={flushSaves}
        onClose={() => {
          setSettingsOpen(false);
          void flushSaves();
        }}
      />
    </ServicesProvider>
  );
}
