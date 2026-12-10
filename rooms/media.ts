import type { Quiz } from "../src/contracts/quiz";
import { toAudienceQuiz } from "../src/contracts/session";
import { imageRefs } from "../src/core/rich-text";

/**
 * Room media (design 2026-12-10 section 4). A room never stores or rewrites image bytes: the quiz
 * text keeps its `[[img:<name>]]` tokens and the owner's library pool serves the files. Which name a
 * device may fetch is ONE rule: the name occurs in the projection the server builds for that
 * device's role right now. This file is that rule; it is pure so the leak tests can drive it.
 */

/** The library's `MediaName` (library/protocol.ts imports from rooms, so this cannot import it back). */
export const MEDIA_NAME = /^[0-9a-f]{24}\.(webp|png|jpg|jpeg)$/;
/** Same cap as the library's `refsPerQuiz`, so a pin never exceeds what a quiz commit can hold. */
export const MAX_MEDIA_REFS = 64;

const unique = (names: string[]): string[] => [...new Set(names)];
const refsOf = (...texts: (string | undefined)[]): string[] =>
  texts.flatMap((text) => (text ? imageRefs(text) : []));

/** Every image the full quiz can show a privileged device: text, answer, options AND presenter notes. */
export function quizRefs(quiz: Pick<Quiz, "themes">): string[] {
  return unique(
    quiz.themes.flatMap((theme) =>
      theme.questions.flatMap((q) =>
        refsOf(
          q.text,
          q.notes,
          q.type === "text" ? q.answer : undefined,
          ...(q.type === "choice" ? q.options : []),
        ),
      ),
    ),
  );
}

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
 * of the quiz (`toAudienceQuiz` drops answers and notes), so a private field cannot leak through
 * this function by construction; `answerText` exists on the view only after an explicit reveal.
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
