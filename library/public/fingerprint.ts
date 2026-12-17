import type { Quiz } from "../../src/contracts/quiz";

/**
 * Canonical content fingerprint (Addendum 8). Same content => same text, whatever the ids, notes, title,
 * case, unicode form, whitespace or the order of the options of a choice question.
 * An unsupported question (schema >= 3, kept verbatim) is covered by the canonical JSON of its `raw` (keys sorted,
 * notes removed), so two copies of the same future content still match. A choice question of 2 to 6 options
 * covers every option.
 * NOT covered (a real edit changes it): punctuation, wording, the order of themes/questions (their
 * position sets the points), the number of options. It is one mechanism of several: moderators can also
 * add a fingerprint to the denylist (`deny_content`), and a takedown keeps a hash-only record.
 */
const norm = (s: string): string =>
  s
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Deterministic JSON: object keys sorted at every level. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function fingerprintText(quiz: Quiz): string {
  return JSON.stringify(
    quiz.themes.map((t) => [
      norm(t.name),
      t.questions.map((q) => {
        if (q.type === "text") return ["t", norm(q.text), norm(q.answer)];
        if (q.type === "unsupported") {
          const { notes: _notes, ...rest } = q.raw;
          return ["u", canonical(rest)];
        }
        if (q.type === "multi") {
          return [
            "m",
            norm(q.text),
            q.options.map(norm).toSorted(),
            q.correctIndexes.map((index) => norm(q.options[index] ?? "")).toSorted(),
          ];
        }
        return [
          "c",
          norm(q.text),
          q.options.map(norm).toSorted(),
          norm(q.options[q.correctIndex] ?? ""),
        ];
      }),
    ]),
  );
}
