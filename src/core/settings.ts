import { QUIZ_LIMITS } from "../contracts/quiz";
import tokens from "../../design/tokens.json";
import { normalizeHex } from "./palette";

export type ThemeMode = "auto" | "dark" | "light";

export interface Settings {
  schema: 1;
  themeMode: ThemeMode;
  preset: "quiet";
  teamCount: number;
  reducedMotion: boolean;
  lastQuizId: string;
  /** Bare file name under `backgrounds/`, empty when the canvas is plain. */
  backgroundImage: string;
  /** Scrim over the wallpaper; floored so text always clears contrast. */
  backgroundDim: number;
  /** Optional custom colours, empty means the generated token. */
  backgroundColor: string;
  accentColor: string;
  focusColor: string;
  /** Desktop: create the projector window fullscreen on its monitor. */
  presenterFullscreen: boolean;
  /** Monitor index for the projector; -1 picks the best automatic choice. */
  presenterMonitor: number;
}

const BACKGROUND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg)$/i;

/** Godot wrote defaults on every save; importing them must not override the rebrand. */
const LEGACY_DEFAULT_ACCENT = tokens.legacy.accent;
const LEGACY_DEFAULT_BACKGROUND = tokens.legacy.background;

export const DEFAULT_SETTINGS: Settings = {
  schema: 1,
  themeMode: "dark",
  preset: "quiet",
  teamCount: 2,
  reducedMotion: false,
  lastQuizId: "",
  backgroundImage: "",
  backgroundDim: 0.6,
  backgroundColor: "",
  accentColor: "",
  focusColor: "",
  presenterFullscreen: true,
  presenterMonitor: -1,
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
    typeof rawBackground === "string" && BACKGROUND_NAME.test(rawBackground) ? rawBackground : "";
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
  return {
    schema: 1,
    themeMode,
    preset: "quiet",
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
    presenterFullscreen: (input.presenterFullscreen ?? input.presenter_fullscreen) !== false,
    presenterMonitor: (() => {
      const rawMonitor =
        input.presenterMonitor ?? input.presenter_monitor ?? input.presenter_screen;
      return typeof rawMonitor === "number" && Number.isInteger(rawMonitor)
        ? clamp(rawMonitor, -1, MAX_MONITORS - 1)
        : DEFAULT_SETTINGS.presenterMonitor;
    })(),
  };
}

export function serializeSettings(settings: Settings): string {
  return JSON.stringify({
    accentColor: settings.accentColor,
    backgroundColor: settings.backgroundColor,
    backgroundDim: settings.backgroundDim,
    backgroundImage: settings.backgroundImage,
    focusColor: settings.focusColor,
    lastQuizId: settings.lastQuizId,
    preset: settings.preset,
    presenterFullscreen: settings.presenterFullscreen,
    presenterMonitor: settings.presenterMonitor,
    reducedMotion: settings.reducedMotion,
    schema: 1,
    teamCount: settings.teamCount,
    themeMode: settings.themeMode,
  });
}

/** Resolves `auto` against the OS preference; always returns a concrete mode. */
export function resolveThemeMode(mode: ThemeMode, prefersDark: boolean): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  return prefersDark ? "dark" : "light";
}
