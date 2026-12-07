/** Frozen quiz content contracts. Schema 2, byte-compatible with the Godot build. */

export type QuestionType = "text" | "choice";

export interface TextQuestion {
  type: "text";
  text: string;
  answer: string;
  /** Host-only note; never copied to the audience payload. */
  notes?: string;
}

export interface ChoiceQuestion {
  type: "choice";
  text: string;
  options: string[];
  correctIndex: number;
  /** Host-only note; never copied to the audience payload. */
  notes?: string;
}

export type Question = TextQuestion | ChoiceQuestion;

export interface Theme {
  name: string;
  questions: Question[];
}

export interface Quiz {
  /** Schema 2, same value as the frozen Godot build. */
  schema: 2;
  /** Runtime only: derived from the file name, never written to disk. */
  id: string;
  title: string;
  version: string;
  themes: Theme[];
}

/**
 * On-disk shape. The id lives in the file name, questions store `correct`
 * instead of `correctIndex`, and a text question has no `options` key at all.
 */
export type QuestionWire =
  | { type: "text"; text: string; answer: string; notes?: string }
  | { type: "choice"; text: string; options: string[]; correct: number; notes?: string };

export interface ThemeWire {
  name: string;
  questions: QuestionWire[];
}

export interface QuizWire {
  schema: 2;
  title: string;
  version: string;
  themes: ThemeWire[];
}

export const QUIZ_LIMITS = {
  schema: 2,
  minThemes: 1,
  maxThemes: 10,
  minQuestions: 1,
  maxQuestions: 10,
  options: 4,
  pointsPerStep: 100,
  minTeams: 2,
  maxTeams: 5,
} as const;

export const CURRENT_CONTENT_VERSION = "1.0.0";
