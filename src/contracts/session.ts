import type { QuestionType } from "./quiz";

/** Stages the audience window can render. Order is part of the sync protocol. */
export enum Stage {
  Idle = 0,
  Board = 1,
  Question = 2,
  Results = 3,
}

export interface Team {
  name: string;
  score: number;
  /** Always `#rrggbb`. */
  color: string;
}

/**
 * Audience-safe content: no answers and no correct index ever cross the sync
 * channel. The host keeps the full `Quiz` locally.
 */
export interface AudienceQuestion {
  type: QuestionType;
  text: string;
  options: string[];
}

export interface AudienceQuiz {
  id: string;
  title: string;
  themes: { name: string; questions: AudienceQuestion[] }[];
}

export interface SessionView {
  quiz: AudienceQuiz;
  seq: number;
  stage: Stage;
  teams: Team[];
  currentTeamIndex: number;
  /** Documented key grammar: `${themeIndex}:${questionIndex}`. */
  answered: string[];
  openQuestion: { themeIndex: number; questionIndex: number } | null;
  reveal: boolean;
  pickedOption: number;
  /** Present only when `reveal` is true, so it cannot leak early. */
  answerText?: string;
  correctOption?: number;
}
