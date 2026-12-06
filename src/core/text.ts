/** Grapheme-aware, invisible-character-safe text helpers. */

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u2800\u3164]/gu;

/** Removes zero-width/control characters pasted from Word, PDF or Telegram. */
export function cleanText(value: string): string {
  return value.replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
}

export function isBlank(value: string): boolean {
  return cleanText(value).length === 0;
}

/** Counts user-perceived characters, falling back to code points. */
export function graphemeLength(value: string): number {
  const segmenter = new Intl.Segmenter("ru", { granularity: "grapheme" });
  return [...segmenter.segment(value)].length;
}
