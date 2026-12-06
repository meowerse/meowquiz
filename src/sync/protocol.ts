import type { GameSession } from "../core/session";
import type { SessionView } from "../contracts/session";
import { toAudienceQuiz } from "../contracts/session";

/** Builds the audience snapshot. Answer fields exist only when revealed. */
export function createSessionView(
  session: GameSession,
  seq: number,
  themeMode: "dark" | "light",
  backgroundImage = "",
  backgroundDim = 0.6,
  reducedMotion = false,
): SessionView {
  const base = {
    sessionId: session.sessionId,
    seq,
    stage: session.stage,
    quiz: toAudienceQuiz(session.quiz),
    quizId: session.quiz.id,
    teams: session.teams.map((team) => ({ ...team })),
    currentTeamIndex: session.currentTeamIndex,
    answered: [...session.answered].toSorted(),
    open: session.open ? { ...session.open } : null,
    pickedOption: session.pickedOption,
    value: session.currentValue(),
    totalQuestions: session.totalQuestions,
    themeMode,
    backgroundImage,
    backgroundDim,
    reducedMotion,
  } as const;

  const question = session.currentQuestion;
  if (session.reveal && question) {
    return {
      ...base,
      stage: "question",
      reveal: true,
      answerText:
        question.type === "text"
          ? question.answer
          : (question.options[question.correctIndex] ?? ""),
      correctOption: question.type === "choice" ? question.correctIndex : null,
    };
  }
  return { ...base, reveal: false };
}
