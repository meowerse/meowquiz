/** Frozen contracts for quiz content. Wave 1/2 slices build against these. */

export type QuestionType = "text" | "choice";

export interface Question {
  type: QuestionType;
  /** May contain inline image tokens: [[img:<file>|s|m|l]] */
  text: string;
  /** Plain answer text with the same token grammar. */
  answer: string;
  /** Only for choice questions; 2-6 entries. */
  options: string[];
  /** Index into options for choice questions, -1 otherwise. */
  correctIndex: number;
}

export interface Theme {
  name: string;
  questions: Question[];
}

export interface Quiz {
  /** Schema 2, same value as the Godot build. */
  schema: 2;
  id: string;
  title: string;
  version: string;
  themes: Theme[];
}

export interface RichTextToken {
  kind: "text" | "image";
  text: string;
  file: string;
  size: "s" | "m" | "l";
}

/** Wire shape: Godot exports snake_case `correct`. Map to `correctIndex` at parse. */
export interface QuestionWire {
  type: QuestionType;
  text: string;
  answer: string;
  options: string[];
  correct: number;
}

export const QUIZ_LIMITS = {
  minThemes: 1,
  maxThemes: 10,
  questionsPerTheme: { min: 1, max: 10 },
  pointsPerStep: 100,
} as const;
