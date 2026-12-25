/** Inline rich text: `[[img:<file>|s|m|l]]` and `[[video:<24 hex>.mp4|webm]]` tokens plus literal text. */

import { cleanText } from "./text";

export type RichRun =
  | { kind: "text"; text: string }
  | { kind: "image"; file: string; size: "s" | "m" | "l" }
  | { kind: "video"; file: string };

const TOKEN =
  /\[\[img:([A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg))(?:\|([sml]))?\]\]|\[\[video:([0-9a-f]{24}\.(?:mp4|webm))\]\]/gi;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg)$/i;
const MAX_FILE_LENGTH = 128;

function safeFile(file: string): boolean {
  return (
    file.length > 0 &&
    file.length <= MAX_FILE_LENGTH &&
    !file.startsWith(".") &&
    !file.includes("..") &&
    !file.includes("/") &&
    !file.includes("\\") &&
    !file.includes(":") &&
    SAFE_FILE.test(file)
  );
}

/** Cheap pre-check: may this string hold a media token at all? */
export function hasMediaToken(input: string): boolean {
  return input.includes("[[img:") || input.includes("[[video:");
}

export function parseRichText(input: string): RichRun[] {
  if (!input) return [];
  if (!hasMediaToken(input)) return [{ kind: "text", text: input }];

  const runs: RichRun[] = [];
  const pushText = (text: string): void => {
    if (!text) return;
    const last = runs[runs.length - 1];
    if (last?.kind === "text") last.text += text;
    else runs.push({ kind: "text", text });
  };

  let cursor = 0;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(input); match !== null; match = TOKEN.exec(input)) {
    const video = match[3];
    const file = video ?? match[1] ?? "";
    if (!video && !safeFile(file)) continue;
    const size = match[2] === "s" || match[2] === "l" ? match[2] : "m";
    pushText(input.slice(cursor, match.index));
    runs.push(video ? { kind: "video", file } : { kind: "image", file, size });
    cursor = match.index + match[0].length;
  }
  pushText(input.slice(cursor));
  if (runs.length === 0) pushText(input);
  return runs;
}

export function plainText(input: string): string {
  if (!hasMediaToken(input)) return cleanText(input);
  return cleanText(
    parseRichText(input)
      .filter((run): run is Extract<RichRun, { kind: "text" }> => run.kind === "text")
      .map((run) => run.text)
      .join(""),
  );
}

export function hasMeaningfulContent(input: string): boolean {
  if (!hasMediaToken(input)) return cleanText(input).length > 0;
  return parseRichText(input).some((run) => run.kind !== "text" || cleanText(run.text).length > 0);
}

function refsOf(input: string, kinds: readonly RichRun["kind"][]): string[] {
  const refs = new Set<string>();
  for (const run of parseRichText(input)) {
    if (run.kind !== "text" && kinds.includes(run.kind)) refs.add(run.file);
  }
  return [...refs];
}

/** Images only: what online libraries and rooms can carry. */
export const imageRefs = (input: string): string[] => refsOf(input, ["image"]);

export const videoRefs = (input: string): string[] => refsOf(input, ["video"]);

/** Whether any string of a quiz (or one question) holds a video; works on the JSON form. */
export const hasVideo = (value: unknown): boolean =>
  videoRefs(JSON.stringify(value) ?? "").length > 0;

/**
 * Every media file (image or video) a quiz references: text, presenter notes, answer and options.
 * The ONE scan
 * shared by the library (GC refs, `refsPerQuiz`) and the rooms (pins, `MAX_MEDIA_REFS`), so a
 * notes-only image is kept alive by GC and counted against the cap on both sides.
 */
export function refsFromQuiz(quiz: {
  themes: { questions: unknown[] }[];
  extra?: Record<string, unknown>;
}): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  const add = (text: string): void => {
    for (const file of refsOf(text, ["image", "video"])) {
      if (seen.has(file)) continue;
      seen.add(file);
      refs.push(file);
    }
  };
  // The quiz look's background (core/appearance.ts) lives in the same media folder.
  const appearance = quiz.extra?.["appearance"] as { background?: unknown } | null | undefined;
  if (typeof appearance?.background === "string") add(appearance.background);
  for (const theme of quiz.themes) {
    for (const raw of theme.questions) {
      if (typeof raw !== "object" || raw === null) continue;
      // schema >= 3 questions of an unknown type are opaque but may still hold images
      const wrapped = raw as { type?: unknown; raw?: unknown };
      const inner = wrapped.type === "unsupported" ? wrapped.raw : raw;
      if (typeof inner !== "object" || inner === null) continue;
      const question = inner as {
        text?: unknown;
        notes?: unknown;
        answer?: unknown;
        options?: unknown;
      };
      if (typeof question.text === "string") add(question.text);
      if (typeof question.notes === "string") add(question.notes);
      if (typeof question.answer === "string") add(question.answer);
      if (Array.isArray(question.options)) {
        for (const option of question.options) if (typeof option === "string") add(option);
      }
    }
  }
  return refs;
}
