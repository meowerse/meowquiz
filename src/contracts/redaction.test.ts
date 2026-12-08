import { describe, expect, test } from "bun:test";
import { createDemoQuiz, questionAt } from "../core/quiz";
import { GameSession } from "../core/session";
import { createSessionView } from "../sync/protocol";
import type { SessionView } from "./session";
import { toAudienceQuiz } from "./session";

const SECRET = "СЕКРЕТ_42";

function textLocation(): { themeIndex: number; questionIndex: number } {
  const quiz = createDemoQuiz();
  for (let themeIndex = 0; themeIndex < quiz.themes.length; themeIndex += 1) {
    const theme = quiz.themes[themeIndex];
    if (!theme) continue;
    for (let questionIndex = 0; questionIndex < theme.questions.length; questionIndex += 1) {
      if (theme.questions[questionIndex]?.type === "text") return { themeIndex, questionIndex };
    }
  }
  throw new Error("в демо-наборе нет текстового вопроса");
}

function choiceLocation(): { themeIndex: number; questionIndex: number } {
  const quiz = createDemoQuiz();
  for (let themeIndex = 0; themeIndex < quiz.themes.length; themeIndex += 1) {
    const theme = quiz.themes[themeIndex];
    if (!theme) continue;
    for (let questionIndex = 0; questionIndex < theme.questions.length; questionIndex += 1) {
      if (theme.questions[questionIndex]?.type === "choice") return { themeIndex, questionIndex };
    }
  }
  throw new Error("в демо-наборе нет вопроса с выбором");
}

function sessionWithSecret(): { session: GameSession; view: SessionView } {
  const quiz = createDemoQuiz();
  const location = textLocation();
  const question = questionAt(quiz, location.themeIndex, location.questionIndex);
  if (!question || question.type !== "text") throw new Error("ожидался текст");
  question.answer = SECRET;
  const session = GameSession.create(quiz, ["A", "B"]);
  session.openQuestion(location.themeIndex, location.questionIndex);
  return { session, view: createSessionView(session, 1, "dark") };
}

describe("audience redaction", () => {
  test("the audience quiz is constructed without any answer field", () => {
    const quiz = createDemoQuiz();
    const audience = toAudienceQuiz(quiz);
    const serialized = JSON.stringify(audience);
    expect(serialized).not.toContain('"answer"');
    expect(serialized).not.toContain('"correct"');
    expect(serialized).not.toContain('"correctIndex"');
    const text = audience.themes[0]?.questions.find((question) => question.type === "text");
    expect(text?.options).toEqual([]);
    // The source quiz is untouched and still carries its answers.
    expect(JSON.stringify(quiz)).toContain('"answer"');
  });

  test("before reveal the serialized view contains no answer at all", () => {
    const { view } = sessionWithSecret();
    const serialized = JSON.stringify(view);
    expect(view.reveal).toBe(false);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("answerText");
    expect(serialized).not.toContain("correctOption");
    expect(serialized).not.toContain('"answer"');
    expect(serialized).not.toContain('"correct"');
  });

  test("after reveal the text answer appears exactly once it is allowed", () => {
    const { session, view } = sessionWithSecret();
    expect(view.reveal).toBe(false);
    session.revealAnswer();
    const revealed = createSessionView(session, 2, "dark");
    expect(revealed.reveal).toBe(true);
    if (!revealed.reveal) throw new Error("ответ должен быть раскрыт");
    expect(revealed.answerText).toBe(SECRET);
    expect(revealed.correctOption).toBeNull();
    expect(JSON.stringify(revealed)).toContain(SECRET);
  });

  test("a choice question exposes the correct index only after the pick", () => {
    const quiz = createDemoQuiz();
    const location = choiceLocation();
    const session = GameSession.create(quiz, ["A", "B"]);
    session.openQuestion(location.themeIndex, location.questionIndex);
    const before = createSessionView(session, 1, "dark");
    expect(JSON.stringify(before)).not.toContain("correctOption");
    session.pickOption(0);
    const after = createSessionView(session, 2, "dark");
    expect(after.reveal).toBe(true);
    if (!after.reveal) throw new Error("ответ должен быть раскрыт");
    expect(after.correctOption).toBe(0);
    expect(after.pickedOption).toBe(0);
  });

  test("reveal is never inferred from a stale open question", () => {
    const { session } = sessionWithSecret();
    session.revealAnswer();
    session.cancelQuestion();
    const view = createSessionView(session, 3, "dark");
    expect(view.reveal).toBe(false);
    expect(JSON.stringify(view)).not.toContain(SECRET);
  });

  test("the verdict view carries the award but never the answer", () => {
    const { session } = sessionWithSecret();
    session.revealAnswer();
    const awarded = session.resolve(true);
    const view = createSessionView(session, 4, "dark", "", 0.6, false, "", "", "", {
      correct: true,
      awarded,
      teamName: "A",
      returnAt: null,
      returnMs: 0,
    });
    expect(view.stage).toBe("verdict");
    expect(view.reveal).toBe(false);
    expect(view.verdict).toEqual({
      correct: true,
      awarded,
      teamName: "A",
      returnAt: null,
      returnMs: 0,
    });
    expect(JSON.stringify(view)).not.toContain(SECRET);
  });

  test("the projector view carries the host appearance", () => {
    const { session } = sessionWithSecret();
    const view = createSessionView(
      session,
      5,
      "light",
      "wall.webp",
      0.72,
      true,
      "#101820",
      "#ff0000",
      "#00ff00",
    );
    expect(view.themeMode).toBe("light");
    expect(view.backgroundImage).toBe("wall.webp");
    expect(view.backgroundDim).toBe(0.72);
    expect(view.reducedMotion).toBe(true);
    expect(view.backgroundColor).toBe("#101820");
    expect(view.accentColor).toBe("#ff0000");
    expect(view.focusColor).toBe("#00ff00");
  });
});
