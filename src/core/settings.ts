import { QUIZ_LIMITS } from "../contracts/quiz";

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
  /** Desktop: create the projector window fullscreen on its monitor. */
  presenterFullscreen: boolean;
}

const BACKGROUND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg)$/i;

export const DEFAULT_SETTINGS: Settings = {
  schema: 1,
  themeMode: "dark",
  preset: "quiet",
  teamCount: 2,
  reducedMotion: false,
  lastQuizId: "",
  backgroundImage: "",
  backgroundDim: 0.6,
  presenterFullscreen: false,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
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
  return {
    schema: 1,
    themeMode,
    preset: "quiet",
    teamCount,
    reducedMotion: (input.reducedMotion ?? input.reduced_motion) === true,
    lastQuizId:
      typeof (input.lastQuizId ?? input.last_quiz_id) === "string"
        ? ((input.lastQuizId ?? input.last_quiz_id) as string)
        : "",
    backgroundImage,
    backgroundDim,
    presenterFullscreen: (input.presenterFullscreen ?? input.presenter_fullscreen) === true,
  };
}

export function serializeSettings(settings: Settings): string {
  return JSON.stringify({
    backgroundDim: settings.backgroundDim,
    backgroundImage: settings.backgroundImage,
    lastQuizId: settings.lastQuizId,
    preset: settings.preset,
    presenterFullscreen: settings.presenterFullscreen,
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
