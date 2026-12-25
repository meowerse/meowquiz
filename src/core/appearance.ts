/**
 * The quiz look ("appearance"; "theme" already means a category): a complete set stored in the
 * schema >= 3 `extra` passthrough, so parse/serialize/clone and every existing hash stay as they are.
 */

import type { Quiz } from "../contracts/quiz";
import { assertSafePath } from "../contracts/storage";
import { makeId } from "./ids";
import { normalizeHex } from "./palette";
import { parseRichText } from "./rich-text";
import type { Settings } from "./settings";
import { VIDEO_NAME } from "./video";

/** Declared in `requires` when a look has background media, so older clients open it read-only. */
export const APPEARANCE_CAPABILITY = "appearance-media";

export interface QuizAppearance {
  themeMode: "dark" | "light";
  backgroundColor: string;
  accentColor: string;
  focusColor: string;
  panelOpacity: number;
  /** Bare file name, "" = none. */
  background: string;
  backgroundDim: number;
}

/** What a window draws. `background` is a path in the operator's storage, "" = none. */
export interface StageLook extends QuizAppearance {
  fromQuiz: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clamped = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(Math.max(value, min), max)
    : fallback;

/** The file name when `value` is exactly one image or video token, else "". */
function backgroundFile(value: unknown): string {
  if (typeof value !== "string") return "";
  const runs = parseRichText(value);
  const run = runs.length === 1 ? runs[0] : undefined;
  if (!run || run.kind === "text") return "";
  return run.kind === "video" && !VIDEO_NAME.test(run.file) ? "" : run.file;
}

/** Validated look of a quiz, or null. Never throws. */
export function quizAppearance(quiz: Pick<Quiz, "schema" | "extra">): QuizAppearance | null {
  const raw = quiz.schema >= 3 ? quiz.extra?.["appearance"] : undefined;
  if (!isObject(raw)) return null;
  return {
    themeMode: raw.themeMode === "light" ? "light" : "dark",
    backgroundColor: normalizeHex(raw.backgroundColor) ?? "",
    accentColor: normalizeHex(raw.accentColor) ?? "",
    focusColor: normalizeHex(raw.focusColor) ?? "",
    panelOpacity: clamped(raw.panelOpacity, 0.55, 1, 0.96),
    background: backgroundFile(raw.background),
    backgroundDim: clamped(raw.backgroundDim, 0.5, 0.85, 0.6),
  };
}

function colourFields(look: QuizAppearance): Omit<QuizAppearance, "background"> {
  return {
    themeMode: look.themeMode,
    backgroundColor: look.backgroundColor,
    accentColor: look.accentColor,
    focusColor: look.focusColor,
    panelOpacity: look.panelOpacity,
    backgroundDim: look.backgroundDim,
  };
}

/** `extra` with `appearance` set or removed and the media capability matching it. */
function withExtra(
  quiz: Quiz,
  appearance: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = { ...quiz.extra };
  if (appearance) extra["appearance"] = appearance;
  else delete extra["appearance"];
  const declared = extra["requires"];
  // A malformed declaration already makes the quiz read-only: keep it as it is.
  if (declared === undefined || Array.isArray(declared)) {
    const requires: unknown[] = (declared ?? []).filter(
      (entry: unknown) => entry !== APPEARANCE_CAPABILITY,
    );
    if (appearance?.["background"]) requires.push(APPEARANCE_CAPABILITY);
    if (requires.length > 0) extra["requires"] = requires;
    else delete extra["requires"];
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

/** Immutable. Sets schema >= 3 and `requires`; keeps unknown appearance keys and other `requires`. */
export function withAppearance(quiz: Quiz, next: QuizAppearance | null): Quiz {
  if (!next && quiz.schema < 3) return quiz;
  let appearance: Record<string, unknown> | null = null;
  if (next) {
    const previous = quiz.extra?.["appearance"];
    appearance = { ...(isObject(previous) ? previous : {}), ...colourFields(next) };
    if (next.background) {
      const kind = VIDEO_NAME.test(next.background) ? "video" : "img";
      appearance["background"] = `[[${kind}:${next.background}]]`;
    } else delete appearance["background"];
  }
  const { extra: _old, ...rest } = quiz;
  const extra = withExtra(quiz, appearance);
  return { ...rest, schema: Math.max(quiz.schema, 3), ...(extra ? { extra } : {}) };
}

/** Copy for a live room: colours only, or no look at all when `keepLook` is false. */
export function roomQuiz(quiz: Quiz, keepLook: boolean): Quiz {
  if (quiz.schema < 3 || quiz.extra?.["appearance"] === undefined) return quiz;
  const look = keepLook ? quizAppearance(quiz) : null;
  // Only the known colour fields: an unknown appearance key could carry a media token.
  const extra = withExtra(quiz, look ? { ...colourFields(look) } : null);
  const { extra: _old, ...rest } = quiz;
  return { ...rest, ...(extra ? { extra } : {}) };
}

/** `mode` is the app's resolved mode; a quiz look brings its own and takes nothing from settings. */
export function stageLook(
  settings: Settings,
  mode: "dark" | "light",
  quiz: Quiz | null,
): StageLook {
  const own = quiz && settings.quizAppearance ? quizAppearance(quiz) : null;
  if (quiz && own) {
    const background = own.background ? `media/${makeId(quiz.id)}/${own.background}` : "";
    return { ...own, background, fromQuiz: true };
  }
  return {
    themeMode: mode,
    backgroundColor: settings.backgroundColor,
    accentColor: settings.accentColor,
    focusColor: settings.focusColor,
    panelOpacity: settings.panelOpacity,
    background: settings.backgroundImage ? `backgrounds/${settings.backgroundImage}` : "",
    backgroundDim: settings.backgroundDim,
    fromQuiz: false,
  };
}

const STAGE_PATH = /^(?:accounts\/[0-9a-f]{32}\/)?(?:backgrounds|media\/[^/]+)\/([^/]+)$/;

/** Accepts [accounts/<32 hex>/](backgrounds/<file> | media/<id>/<file>); a bare name means backgrounds/. */
export function parseStageRef(value: string): { path: string; video: boolean } | null {
  const path = value.includes("/") ? value : `backgrounds/${value}`;
  const file = STAGE_PATH.exec(path)?.[1];
  if (!file || path.includes("\\") || path.includes(":")) return null;
  const video = VIDEO_NAME.test(file);
  if (!video && backgroundFile(`[[img:${file}]]`) !== file) return null;
  try {
    return assertSafePath(path) === path ? { path, video } : null;
  } catch {
    return null;
  }
}
