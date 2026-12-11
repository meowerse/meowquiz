/** Frozen quiz content contracts. Schema 2, byte-compatible with the Godot build. */

export type QuestionType = "text" | "choice";

export interface TextQuestion {
  type: "text";
  text: string;
  answer: string;
  /** Host-only note; never copied to the audience payload. */
  notes?: string;
  /** Schema >= 3 only: keys this client does not know, re-emitted verbatim on save. */
  extra?: Record<string, unknown>;
}

export interface ChoiceQuestion {
  type: "choice";
  text: string;
  options: string[];
  correctIndex: number;
  /** Host-only note; never copied to the audience payload. */
  notes?: string;
  /** Schema >= 3 only: keys this client does not know, re-emitted verbatim on save. */
  extra?: Record<string, unknown>;
}

/** A question type this client cannot play (schema >= 3). Kept verbatim, never playable, never projected. */
export interface UnsupportedQuestion {
  type: "unsupported";
  raw: Record<string, unknown>;
}

/** What this client can play, edit and project. */
export type PlayableQuestion = TextQuestion | ChoiceQuestion;

export type Question = PlayableQuestion | UnsupportedQuestion;

export interface Theme {
  name: string;
  questions: Question[];
  /** Schema >= 3 only: unknown theme keys, re-emitted verbatim. */
  extra?: Record<string, unknown>;
}

export interface Quiz {
  /** 2 = frozen Godot-compatible shape; >= 3 = may hold content schema-2 readers cannot represent. Sticky. */
  schema: number;
  /** Runtime only: derived from the file name, never written to disk. */
  id: string;
  title: string;
  version: string;
  themes: Theme[];
  /** Schema >= 3 only: unknown quiz-level keys, re-emitted verbatim. */
  extra?: Record<string, unknown>;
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
  schema: number;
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

/** Highest schema this client reads and writes. Anything above is read-only ("made with a newer version"). */
export const MAX_KNOWN_SCHEMA = 3;

export const CURRENT_CONTENT_VERSION = "1.0.0";
