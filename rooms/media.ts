import type { Quiz } from "../src/contracts/quiz";
import { toAudienceQuiz } from "../src/contracts/session";
import { imageRefs, refsFromQuiz } from "../src/core/rich-text";

/**
 * Room media (design 2026-12-10 section 4). A room never stores or rewrites image bytes: the quiz
 * text keeps its `[[img:<name>]]` tokens and the owner's library pool serves the files. Which name a
 * device may fetch is ONE rule: the name occurs in the projection the server builds for that
 * device's role right now. This file is that rule; it is pure so the leak tests can drive it.
 */

/** The library's `MediaName` (library/protocol.ts imports from rooms, so this cannot import it back). */
export const MEDIA_NAME = /^[0-9a-f]{24}\.(webp|png|jpg|jpeg)$/;
/** Same cap as the library's `refsPerQuiz` (both count `refsFromQuiz`, notes included), so a pin never exceeds what a quiz commit can hold. */
export const MAX_MEDIA_REFS = 64;

const unique = (names: string[]): string[] => [...new Set(names)];
const refsOf = (...texts: (string | undefined)[]): string[] =>
  texts.flatMap((text) => (text ? imageRefs(text) : []));

/**
 * Every image the full quiz can show a privileged device: text, answer, options AND presenter
 * notes. It is the library's own scan (`refsFromQuiz`), so the room pins exactly the names the
 * library keeps alive and counts (a notes-only image included).
 */
export const quizRefs = (quiz: Pick<Quiz, "themes" | "extra">): string[] => refsFromQuiz(quiz);

/** A quiz is pinnable when every ref is a library `MediaName` and there are at most 64. */
export const refsValid = (refs: string[]): boolean =>
  refs.length <= MAX_MEDIA_REFS && refs.every((name) => MEDIA_NAME.test(name));

/** The slice of the public view this rule reads (`PublicView` satisfies it). */
export interface PublicMediaView {
  open: { themeIndex: number; questionIndex: number } | null;
  reveal: boolean;
  answerText?: string;
}

/**
 * Images a viewer or display may fetch at this revision: the open question's text and options (they
 * are in the public view), and the answer only once `reveal` is true. Built from the audience copy
 * of the quiz and the view's `reveal` flag. This is NOT a second gate: the real protection is the
 * projection itself (`toAudienceQuiz` and the public view never carry answers or notes before
 * reveal). This function only reports which names that already-safe projection mentions, and the
 * leak walk (rooms/leak.test.ts) checks it against every command.
 */
export function publicRefs(view: PublicMediaView, quiz: Quiz): string[] {
  const open = view.open;
  const question = open
    ? toAudienceQuiz(quiz).themes[open.themeIndex]?.questions[open.questionIndex]
    : undefined;
  return unique([
    ...(question ? refsOf(question.text, ...question.options) : []),
    ...(view.reveal ? refsOf(view.answerText) : []),
  ]);
}
