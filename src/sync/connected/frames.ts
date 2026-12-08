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
  const candidate = {
    ...view,
    seq: rev,
    quiz,
    language: getLanguage(),
    backgroundImage: "",
    timerEndsAt: rebaseDeadline(ends, serverNow, localNow),
    timerStartsAt: rebaseDeadline(starts, serverNow, localNow),
  };
  return isSessionView(candidate) ? candidate : null;
}
