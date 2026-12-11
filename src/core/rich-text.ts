/** Inline rich text: `[[img:<file>|s|m|l]]` tokens plus literal text. */

import { cleanText } from "./text";

export type RichRun =
  | { kind: "text"; text: string }
  | { kind: "image"; file: string; size: "s" | "m" | "l" };

const TOKEN = /\[\[img:([A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg))(?:\|([sml]))?\]\]/gi;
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

export function parseRichText(input: string): RichRun[] {
  if (!input) return [];
  if (!input.includes("[[img:")) return [{ kind: "text", text: input }];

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
    const file = match[1] ?? "";
    if (!safeFile(file)) continue;
    const size = match[2] === "s" || match[2] === "l" ? match[2] : "m";
    pushText(input.slice(cursor, match.index));
    runs.push({ kind: "image", file, size });
    cursor = match.index + match[0].length;
  }
  pushText(input.slice(cursor));
  if (runs.length === 0) pushText(input);
  return runs;
}

export function plainText(input: string): string {
  if (!input.includes("[[img:")) return cleanText(input);
  return cleanText(
    parseRichText(input)
      .filter((run): run is Extract<RichRun, { kind: "text" }> => run.kind === "text")
      .map((run) => run.text)
      .join(""),
  );
}

export function hasMeaningfulContent(input: string): boolean {
  if (!input.includes("[[img:")) return cleanText(input).length > 0;
  return parseRichText(input).some((run) => run.kind === "image" || cleanText(run.text).length > 0);
}

export function imageRefs(input: string): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const run of parseRichText(input)) {
    if (run.kind !== "image" || seen.has(run.file)) continue;
    seen.add(run.file);
    refs.push(run.file);
  }
  return refs;
}

/**
 * Every library image a quiz references: text, presenter notes, answer and options. The ONE scan
 * shared by the library (GC refs, `refsPerQuiz`) and the rooms (pins, `MAX_MEDIA_REFS`), so a
 * notes-only image is kept alive by GC and counted against the cap on both sides.
 */
export function refsFromQuiz(quiz: { themes: { questions: unknown[] }[] }): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  const add = (text: string): void => {
    for (const file of imageRefs(text)) {
      if (seen.has(file)) continue;
      seen.add(file);
      refs.push(file);
    }
  };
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
