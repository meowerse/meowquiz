import type { Quiz } from "../../src/contracts/quiz";

/**
 * Canonical content fingerprint (Addendum 8). Same content => same text, whatever the ids, notes, title,
 * case, unicode form, whitespace or the order of the options of a choice question.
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

export function fingerprintText(quiz: Quiz): string {
  return JSON.stringify(
    quiz.themes.map((t) => [
      norm(t.name),
      t.questions.map((q) =>
        q.type === "text"
          ? ["t", norm(q.text), norm(q.answer)]
          : [
              "c",
              norm(q.text),
              q.options.map(norm).toSorted(),
              norm(q.options[q.correctIndex] ?? ""),
            ],
      ),
    ]),
  );
}
