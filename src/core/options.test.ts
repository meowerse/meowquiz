import { describe, expect, test } from "bun:test";
import type { Quiz } from "../contracts/quiz";
import { toAudienceQuiz } from "../contracts/session";
import { setLanguagePref } from "../i18n";
import { createDemoQuiz, parseQuiz, serializeQuiz, serializeQuizText, validateQuiz } from "./quiz";
import { GameSession } from "./session";

const LETTERS = "abcdef";

/** The demo quiz with its first choice question resized to `n` options (correct = last). */
function withOptions(n: number): Quiz {
  const quiz = createDemoQuiz("en");
  const q = quiz.themes.flatMap((theme) => theme.questions).find((c) => c.type === "choice");
  if (q?.type !== "choice") throw new Error("demo has no choice question");
  q.options = Array.from({ length: n }, (_, i) => `option ${LETTERS[i] ?? i}`);
  q.correctIndex = n - 1;
  return quiz;
}

/** Today's shipped parseChoice, frozen here as the "old client". */
const oldRoundTrip = (q: Record<string, unknown>) => ({
  type: "choice",
  text: String(q.text),
  options: (q.options as unknown[]).map((o) => String(o)),
  correct: Number.isInteger(q.correct) ? q.correct : -1,
  ...(q.notes ? { notes: q.notes } : {}),
});

describe("2..6 options", () => {
  test.each([2, 3, 4, 5, 6])("%i options validate", (n) => {
    expect(validateQuiz(withOptions(n))).toEqual([]);
  });

  test.each([0, 1, 7, 8])("%i options are rejected, in both languages", (n) => {
    try {
      setLanguagePref("en");
      expect(validateQuiz(withOptions(n)).join("\n")).toContain("2 to 6");
      setLanguagePref("ru");
      expect(validateQuiz(withOptions(n)).join("\n")).toContain("от 2 до 6");
    } finally {
      setLanguagePref("auto");
    }
  });

  test.each([2, 3, 4, 5, 6])("parse -> serialize is byte-identical for %i options", (n) => {
    const text = serializeQuizText(withOptions(n));
    expect(serializeQuizText(parseQuiz(JSON.parse(text), "q"))).toBe(text);
  });

  test("an old client (choice parse = map options + exact correct) round-trips a 6-option doc untouched", () => {
    const wire = JSON.parse(JSON.stringify(serializeQuiz(withOptions(6)))) as ReturnType<
      typeof serializeQuiz
    >;
    for (const theme of wire.themes)
      for (const q of theme.questions) if (q.type === "choice") expect(oldRoundTrip(q)).toEqual(q);
  });

  test("the audience copy of a 6-option question carries the options and never the answer", () => {
    const audience = JSON.stringify(toAudienceQuiz(withOptions(6)));
    expect(audience).toContain("option f");
    expect(audience).not.toContain("correct");
  });

  test("a restored pick of option 5 is kept for 6 options and dropped at 6", () => {
    const quiz = withOptions(6);
    const session = GameSession.create(quiz, ["A", "B"]);
    const at = quiz.themes
      .flatMap((theme, ti) => theme.questions.map((q, qi) => ({ q, ti, qi })))
      .find((c) => c.q.type === "choice");
    if (!at) throw new Error("no choice");
    session.openQuestion(at.ti, at.qi);
    expect(session.pickOption(5)).toBe(true);
    expect(session.pickOption(6)).toBe(false);
    const state = session.toState();
    expect(GameSession.fromState({ ...state, reveal: true })?.pickedOption).toBe(5);
    expect(
      GameSession.fromState({ ...state, reveal: true, pickedOption: 6 })?.pickedOption,
    ).toBeNull();
  });
});
