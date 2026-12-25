import { QUIZ_LIMITS } from "../contracts/quiz";
import tokens from "../../design/tokens.json";
import { isLanguagePref, type LanguagePref } from "../i18n";
import { normalizeHex } from "./palette";
import { AUTO_RETURN_CHOICES, DEFAULT_AUTO_RETURN } from "./verdict-timer";
import { VIDEO_NAME } from "./video";

export type ThemeMode = "auto" | "dark" | "light";

export interface Settings {
  schema: 1;
  themeMode: ThemeMode;
  preset: "quiet";
  /** UI language; `auto` follows the browser/OS (navigator.languages). Absent in old files. */
  language: LanguagePref;
  teamCount: number;
  reducedMotion: boolean;
  lastQuizId: string;
  /** Bare image or video file name under `backgrounds/`, empty when the canvas is plain. */
  backgroundImage: string;
  /** Scrim over the wallpaper; floored so text always clears contrast. */
  backgroundDim: number;
  /** Optional custom colours, empty means the generated token. */
  backgroundColor: string;
  accentColor: string;
  focusColor: string;
  /** A quiz with its own look replaces the app look while it is played. */
  quizAppearance: boolean;
  /** Desktop: create the projector window fullscreen on its monitor. */
  presenterFullscreen: boolean;
  /** One-time migration marker: old false values predate the fullscreen default. */
  presenterFullscreenMigrated?: boolean;
  /** Monitor index for the projector; -1 picks the best automatic choice. */
  presenterMonitor: number;
  /** Panel fill opacity over the wallpaper; 1 is fully opaque. */
  panelOpacity: number;
  /** Projector typography multiplier (0.8–2.0), mirroring Godot. */
  presenterScale: number;
  /** Operator UI zoom (0.8–1.4), mirroring Godot's ui_scale. */
  uiScale: number;
  /** Seconds before the optional question countdown ends; 0 disables it. */
  timerSeconds: number;
  /** Read-delay in seconds before the timer starts itself; 0 keeps the manual start. */
  timerAutoDelay: number;
  /** Seconds the verdict stays before the board returns by itself; 0 keeps the manual "Next". */
  verdictAutoReturn: number;
  /** Last operator window geometry; -1 x/y means "let the OS place it". */
  windowWidth: number;
  windowHeight: number;
  windowX: number;
  windowY: number;
}

const BACKGROUND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg)$/i;

/** Godot wrote defaults on every save; importing them must not override the rebrand. */
const LEGACY_DEFAULT_ACCENT = tokens.legacy.accent;
const LEGACY_DEFAULT_BACKGROUND = tokens.legacy.background;

export const DEFAULT_SETTINGS: Settings = {
  schema: 1,
  themeMode: "dark",
  preset: "quiet",
  language: "auto",
  teamCount: 2,
  reducedMotion: false,
  lastQuizId: "",
  backgroundImage: "",
  backgroundDim: 0.6,
  backgroundColor: "",
  accentColor: "",
  focusColor: "",
  quizAppearance: true,
  presenterFullscreen: true,
  presenterFullscreenMigrated: true,
  presenterMonitor: -1,
  panelOpacity: 0.96,
  presenterScale: 1,
  uiScale: 1,
  timerSeconds: 0,
  timerAutoDelay: 0,
  verdictAutoReturn: DEFAULT_AUTO_RETURN,
  windowWidth: 1280,
  windowHeight: 720,
  windowX: -1,
  windowY: -1,
};

/** Upper bound keeps a corrupt settings file from asking for monitor 9999. */
export const MAX_MONITORS = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Legacy Godot settings stored `{"color": {"r": 0.1, "g": 0.1, "b": 0.1}}`. */
function legacyColorObject(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const parts = [raw.r, raw.g, raw.b];
  if (!parts.every((part) => typeof part === "number" && Number.isFinite(part))) return null;
  const values = parts as number[];
  // Godot writes 0..1 floats; a few very old builds wrote 0..255 bytes.
  const scale = values.some((part) => part > 1);
  const hex = (part: number): string =>
    Math.round(scale ? clamp(part, 0, 255) : clamp(part, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${hex(values[0] ?? 0)}${hex(values[1] ?? 0)}${hex(values[2] ?? 0)}`;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function pairOr(value: unknown, fallback: [number, number]): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return fallback;
  const [first, second] = value;
  if (typeof first !== "number" || typeof second !== "number") return fallback;
  if (!Number.isFinite(first) || !Number.isFinite(second)) return fallback;
  return [first, second];
}

/** Loads partial or legacy settings with defaults; never throws. */
export function normalizeSettings(raw: unknown): Settings {
  const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  // Accept the frozen Godot snake_case settings as well as the MeowQuiz keys.
  const mode = input.themeMode ?? input.theme_mode;
  const themeMode: ThemeMode =
    mode === "dark" || mode === "light" || mode === "auto" ? mode : DEFAULT_SETTINGS.themeMode;
  const rawTeamCount = input.teamCount ?? input.team_count;
  const teamCount =
    typeof rawTeamCount === "number" && Number.isFinite(rawTeamCount)
      ? clamp(Math.round(rawTeamCount), QUIZ_LIMITS.minTeams, QUIZ_LIMITS.maxTeams)
      : DEFAULT_SETTINGS.teamCount;
  const rawBackground = input.backgroundImage ?? input.background_image;
  const backgroundImage =
    typeof rawBackground === "string" &&
    (BACKGROUND_NAME.test(rawBackground) || VIDEO_NAME.test(rawBackground))
      ? rawBackground
      : "";
  const rawDim = input.backgroundDim ?? input.background_dim;
  const backgroundDim =
    typeof rawDim === "number" && Number.isFinite(rawDim)
      ? clamp(rawDim, 0.5, 0.85)
      : DEFAULT_SETTINGS.backgroundDim;
  const legacyAccent = normalizeHex(input.accent);
  const accentColor =
    normalizeHex(input.accentColor) ??
    normalizeHex(input.accent_color) ??
    (legacyAccent === LEGACY_DEFAULT_ACCENT ? "" : legacyAccent) ??
    "";
  const legacyBackground = normalizeHex(input.background);
  const backgroundColor =
    normalizeHex(input.backgroundColor) ??
    normalizeHex(input.background_color) ??
    (legacyBackground === LEGACY_DEFAULT_BACKGROUND ? "" : legacyBackground) ??
    legacyColorObject(input.color) ??
    "";
  const focusColor = normalizeHex(input.focusColor) ?? normalizeHex(input.focus_color) ?? "";
  const windowSize = pairOr(
    input.windowSize ??
      input.window_size ?? [
        numberOr(input.windowWidth ?? input.window_width, DEFAULT_SETTINGS.windowWidth),
        numberOr(input.windowHeight ?? input.window_height, DEFAULT_SETTINGS.windowHeight),
      ],
    [DEFAULT_SETTINGS.windowWidth, DEFAULT_SETTINGS.windowHeight],
  );
  const windowPosition = pairOr(
    input.windowPosition ??
      input.window_position ?? [
        numberOr(input.windowX ?? input.window_x, DEFAULT_SETTINGS.windowX),
        numberOr(input.windowY ?? input.window_y, DEFAULT_SETTINGS.windowY),
      ],
    [DEFAULT_SETTINGS.windowX, DEFAULT_SETTINGS.windowY],
  );
  const fullscreenMigrated =
    (input.presenterFullscreenMigrated ?? input.presenter_fullscreen_migrated) === true;
  const storedFullscreen = (input.presenterFullscreen ?? input.presenter_fullscreen) !== false;
  return {
    schema: 1,
    themeMode,
    preset: "quiet",
    language: isLanguagePref(input.language) ? input.language : DEFAULT_SETTINGS.language,
    teamCount,
    reducedMotion: (input.reducedMotion ?? input.reduced_motion) === true,
    lastQuizId: (() => {
      const value = input.lastQuizId ?? input.last_quiz_id;
      return typeof value === "string" ? value : "";
    })(),
    backgroundImage,
    backgroundDim,
    backgroundColor,
    accentColor,
    focusColor,
    quizAppearance: input.quizAppearance !== false,
    presenterFullscreen: fullscreenMigrated ? storedFullscreen : true,
    presenterFullscreenMigrated: true,
    presenterMonitor: (() => {
      const rawMonitor =
        input.presenterMonitor ?? input.presenter_monitor ?? input.presenter_screen;
      return typeof rawMonitor === "number" && Number.isInteger(rawMonitor)
        ? clamp(rawMonitor, -1, MAX_MONITORS - 1)
        : DEFAULT_SETTINGS.presenterMonitor;
    })(),
    panelOpacity: clamp(
      numberOr(input.panelOpacity ?? input.panel_opacity, DEFAULT_SETTINGS.panelOpacity),
      0.55,
      1,
    ),
    presenterScale: clamp(
      numberOr(input.presenterScale ?? input.presenter_scale, DEFAULT_SETTINGS.presenterScale),
      0.8,
      2,
    ),
    uiScale: clamp(numberOr(input.uiScale ?? input.ui_scale, DEFAULT_SETTINGS.uiScale), 0.8, 1.4),
    timerSeconds: clamp(
      Math.round(
        numberOr(input.timerSeconds ?? input.timer_seconds, DEFAULT_SETTINGS.timerSeconds),
      ),
      0,
      300,
    ),
    timerAutoDelay: [3, 5, 10].includes(Number(input.timerAutoDelay))
      ? Number(input.timerAutoDelay)
      : 0,
    verdictAutoReturn: (AUTO_RETURN_CHOICES as readonly unknown[]).includes(input.verdictAutoReturn)
      ? Number(input.verdictAutoReturn)
      : 0, // an existing file without the key predates the feature: upgrades keep the manual "Next"
    windowWidth: clamp(Math.round(windowSize[0]), 960, 7680),
    windowHeight: clamp(Math.round(windowSize[1]), 540, 4320),
    windowX: clamp(Math.round(windowPosition[0]), -16384, 16384),
    windowY: clamp(Math.round(windowPosition[1]), -16384, 16384),
  };
}

export function serializeSettings(settings: Settings): string {
  return JSON.stringify({
    accentColor: settings.accentColor,
    backgroundColor: settings.backgroundColor,
    backgroundDim: settings.backgroundDim,
    backgroundImage: settings.backgroundImage,
    focusColor: settings.focusColor,
    language: settings.language,
    lastQuizId: settings.lastQuizId,
    panelOpacity: settings.panelOpacity,
    preset: settings.preset,
    presenterFullscreen: settings.presenterFullscreen,
    presenterFullscreenMigrated: settings.presenterFullscreenMigrated ?? true,
    presenterMonitor: settings.presenterMonitor,
    presenterScale: settings.presenterScale,
    quizAppearance: settings.quizAppearance,
    reducedMotion: settings.reducedMotion,
    schema: 1,
    teamCount: settings.teamCount,
    themeMode: settings.themeMode,
    timerAutoDelay: settings.timerAutoDelay,
    timerSeconds: settings.timerSeconds,
    uiScale: settings.uiScale,
    verdictAutoReturn: settings.verdictAutoReturn,
    windowHeight: settings.windowHeight,
    windowWidth: settings.windowWidth,
    windowX: settings.windowX,
    windowY: settings.windowY,
  });
}

/** Resolves `auto` against the OS preference; always returns a concrete mode. */
export function resolveThemeMode(mode: ThemeMode, prefersDark: boolean): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  return prefersDark ? "dark" : "light";
}
