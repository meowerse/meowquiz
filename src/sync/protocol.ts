import type { GameSession } from "../core/session";
import type { SessionView, VerdictInfo } from "../contracts/session";
import { toAudienceQuiz } from "../contracts/session";
import { optionAnswerText } from "../core/quiz";
import type { Language } from "../i18n";

/** Builds the audience snapshot. Answer fields exist only when revealed. */
export function createSessionView(
  session: GameSession,
  seq: number,
  themeMode: "dark" | "light",
  backgroundImage = "",
  backgroundDim = 0.6,
  reducedMotion = false,
  backgroundColor = "",
  accentColor = "",
  focusColor = "",
  verdict: VerdictInfo | null = null,
  panelOpacity = 0.96,
  presenterScale = 1,
  now = Date.now(),
  language: Language = "ru",
): SessionView {
  const question = session.currentQuestion;
  const base = {
    sessionId: session.sessionId,
    seq,
    stage: session.stage,
    quiz: toAudienceQuiz(session.quiz),
    quizId: session.quiz.id,
    teams: session.activeTeams.map((team) => ({
      id: team.id,
      name: team.name,
      score: team.score,
      colorIndex: team.colorIndex,
    })),
    currentTeamId: session.currentTeamId,
    answered: [...session.answered].toSorted(),
    open: session.open ? { ...session.open } : null,
    pickedOption: session.pickedOption,
    ...(question?.type === "multi" ? { pickedOptions: [...session.pickedOptions] } : {}),
    value: session.currentValue(),
    totalQuestions: session.totalQuestions,
    themeMode,
    backgroundImage,
    backgroundDim,
    backgroundColor,
    accentColor,
    focusColor,
    panelOpacity,
    presenterScale,
    reducedMotion,
    language,
    timerDuration: session.timerDuration,
    timerEndsAt: session.timerDeadline,
    timerStartsAt: session.timerStartsAt,
    timerRemaining: session.timerRemaining(now),
    timerRunning: session.timerRunning && session.timerRemaining(now) > 0,
    verdict,
  } as const;

  if (verdict) {
    return { ...base, stage: "verdict", reveal: false };
  }

  if (session.reveal && question) {
    return {
      ...base,
      stage: "question",
      reveal: true,
      answerText: question.type === "text" ? question.answer : optionAnswerText(question),
      correctOption: question.type === "choice" ? question.correctIndex : null,
      ...(question.type === "multi" ? { correctOptions: [...question.correctIndexes] } : {}),
    };
  }
  return { ...base, reveal: false };
}
