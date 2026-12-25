/** Frozen quiz content contracts. Schema 2, byte-compatible with the Godot build. */

export type QuestionType = "text" | "choice" | "multi";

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

/** Multiple-correct choice: the player selects a set, graded exactly against `correctIndexes`. */
export interface MultiChoiceQuestion {
  type: "multi";
  text: string;
  options: string[];
  /** Unique stored option indexes; order is not significant for grading. */
  correctIndexes: number[];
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
export type PlayableQuestion = TextQuestion | ChoiceQuestion | MultiChoiceQuestion;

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
  | { type: "choice"; text: string; options: string[]; correct: number; notes?: string }
  | {
      type: "multi";
      text: string;
      options: string[];
      correct: number[];
      notes?: string;
    };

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
  minOptions: 2,
  maxOptions: 6,
  pointsPerStep: 100,
  minTeams: 2,
  maxTeams: 12,
} as const;

/** Highest schema this client reads and writes. Anything above is read-only ("made with a newer version"). */
export const MAX_KNOWN_SCHEMA = 3;

/**
 * Owner decision (Addendum 8): quizzes with content older clients cannot play (2/3/5/6 options,
 * true/false, multiple-correct, schema >= 3) must not be DISTRIBUTED until the compatibility guard
 * is deployed on the library Worker and the web build. The guard is deployed, so this is true;
 * set it and SERVER_NEW_CONTENT back to false together to restore the rollback hold.
 */
export const NEW_CONTENT_DISTRIBUTION: boolean = true;

/**
 * Server twin of NEW_CONTENT_DISTRIBUTION, shared by the public library (`PUBLIC_NEW_CONTENT`) and the rooms
 * Worker (room creation). The Workers are compiled separately from the web build: flip this together with
 * NEW_CONTENT_DISTRIBUTION, by hand, in the same release.
 */
export const SERVER_NEW_CONTENT: boolean = true;

/**
 * Writer capability declaration: only what this client can actually EDIT (schema >= 3 and unsupported questions
 * are read-only here and never pushed, so they are never declared; schema_downgrade is unconditional).
 * This client edits and preserves these kinds of content, so the library Worker
 * lets its writes replace a head that uses them. Sent as CAPABILITY_HEADER on every library commit; absent or
 * short on one (an older client) means the Worker refuses a write that would drop that capability.
 */
export const WRITER_CAPABILITIES: readonly string[] = [
  "options-variable",
  "question-multiple",
  "appearance-media",
];
export const CAPABILITY_HEADER = "x-mq-capabilities";

/**
 * Capabilities this client understands. A schema >= 3 document may declare `requires: string[]`;
 * any entry not listed here makes the quiz read-only ("made with a newer version").
 */
export const KNOWN_CAPABILITIES: readonly string[] = [
  "options-variable",
  "question-multiple",
  "appearance-media",
];

export const CURRENT_CONTENT_VERSION = "1.0.0";
