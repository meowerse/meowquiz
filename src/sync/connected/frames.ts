import type { AudienceQuiz, SessionView } from "../../contracts/session";
import { isSessionView } from "../../contracts/sync";
import { getLanguage } from "../../i18n";
import { rebaseDeadline } from "./clock";

/**
 * Turns a server frame into a `SessionView` for the unchanged presenter, or `null` when it does
 * not validate. Fail closed: nothing that fails `isSessionView` is ever rendered, and the
 * server's `language` is never trusted (each device keeps its own).
 */
export function toSessionView(
  raw: unknown,
  rev: number,
  quiz: AudienceQuiz | null,
  serverNow: number,
  localNow: number,
): SessionView | null {
  if (typeof raw !== "object" || raw === null) return null;
  const view = raw as Record<string, unknown>;
  const ends = typeof view["timerEndsAt"] === "number" ? view["timerEndsAt"] : null;
  const starts = typeof view["timerStartsAt"] === "number" ? view["timerStartsAt"] : null;
  // The verdict countdown is a server instant too; the rest of the verdict is left to the schema.
  const verdict = view["verdict"];
  // An older server sends no countdown fields: such a verdict is manual (null / 0), never rejected.
  const rebasedVerdict =
    typeof verdict === "object" && verdict !== null
      ? {
          returnMs: 0,
          ...verdict,
          returnAt: rebaseDeadline(
            typeof (verdict as { returnAt?: unknown }).returnAt === "number"
              ? (verdict as { returnAt: number }).returnAt
              : null,
            serverNow,
            localNow,
          ),
        }
      : verdict;
  const candidate = {
    ...view,
    verdict: rebasedVerdict,
    seq: rev,
    quiz,
    language: getLanguage(),
    backgroundImage: "",
    timerEndsAt: rebaseDeadline(ends, serverNow, localNow),
    timerStartsAt: rebaseDeadline(starts, serverNow, localNow),
  };
  return isSessionView(candidate) ? candidate : null;
}

/**
 * The room keeps a verdict until someone sends `continue`; the countdown ends it on every client
 * at the same server instant instead. Past `returnAt` the view is what the server would send once
 * the verdict is gone: the board, or the results when that was the last question.
 */
export function expireVerdict(view: SessionView, now: number): SessionView {
  const { verdict } = view;
  if (!verdict || verdict.returnAt === null || now < verdict.returnAt) return view;
  const finished = view.totalQuestions > 0 && view.answered.length >= view.totalQuestions;
  return { ...view, stage: finished ? "results" : "board", verdict: null, reveal: false };
}
