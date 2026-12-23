import type { QuestionType, Quiz } from "./quiz";

/** Stages the audience window can render. */
export type Stage = "idle" | "board" | "question" | "verdict" | "results";

export interface VerdictInfo {
  correct: boolean;
  awarded: number;
  teamName: string;
  /** Auto-return instant on the clock that owns the verdict; `null` while held or switched off. */
  returnAt: number | null;
  /** Full countdown length in ms (progress bar); 0 without a countdown. */
  returnMs: number;
}

export interface Team {
  /** Immutable stable identity minted at creation; state, views and commands reference it. */
  id: string;
  name: string;
  score: number;
  /** Index into the design team palette; never a raw colour. */
  colorIndex: number;
  /** Hidden from active play, projector and live standings; history stays in the session. */
  archived?: boolean | undefined;
}

/** Audience-safe question: text and options only. */
export interface AudienceQuestion {
  type: QuestionType;
  text: string;
  options: string[];
}

export interface AudienceTheme {
  name: string;
  questions: AudienceQuestion[];
}

export interface AudienceQuiz {
  title: string;
  themes: AudienceTheme[];
}

/** One video at a time: `slot` is the field it sits in (`q:0`, `o2:0`, `a:0`). */
export interface VideoCue {
  slot: string;
  playing: boolean;
  /** Seconds. Applied when `cue` changes (and when the element is first mounted). */
  time: number;
  /** Command counter: heartbeats repeat it, so they never re-seek. */
  cue: number;
  big: boolean;
  volume: number;
}

interface SessionViewBase {
  sessionId: string;
  seq: number;
  stage: Stage;
  /** Present once a quiz is selected, `null` while idle. */
  quiz: AudienceQuiz | null;
  quizId: string;
  teams: Team[];
  currentTeamId: string | null;
  /** Documented key grammar: `themeIndex:questionIndex`. */
  answered: string[];
  open: { themeIndex: number; questionIndex: number } | null;
  pickedOption: number | null;
  /** Multi-correct selections (stored option indexes); present while a multi question is open. */
  pickedOptions?: number[] | undefined;
  /** Current question value in points, 0 when no question is open. */
  value: number;
  totalQuestions: number;
  /** Resolved theme so the projector matches the operator window. */
  themeMode: "dark" | "light";
  /** Stage wallpaper file under `backgrounds/`, empty for the plain canvas. */
  backgroundImage: string;
  backgroundDim: number;
  backgroundColor: string;
  accentColor: string;
  focusColor: string;
  /** Panel fill opacity over the wallpaper (0.55–1). */
  panelOpacity: number;
  /** Projector typography multiplier (0.8–2). */
  presenterScale: number;
  reducedMotion: boolean;
  /** Host's resolved UI language; the projector follows it so both windows always match. */
  language: "ru" | "en";
  /** The quiz holds a video somewhere, so the player window asks for a gesture to allow sound. */
  hasVideo?: boolean;
  /** Host's playback command for the open question; never names a file. */
  video?: VideoCue | null;
  /** Host-controlled countdown for the open question. */
  timerDuration: number;
  timerEndsAt: number | null;
  /** Autostart read-delay end: the timer shows as waiting until this instant. */
  timerStartsAt: number | null;
  timerRemaining: number;
  timerRunning: boolean;
  /** Present only while the host keeps the resolved verdict on screen. */
  verdict: VerdictInfo | null;
}

/**
 * Discriminated on `reveal`: the answer fields literally do not exist on the
 * un-revealed variant, so no serializer or renderer can leak them early.
 */
export type SessionView = SessionViewBase &
  (
    | { reveal: false }
    | {
        reveal: true;
        answerText: string;
        correctOption: number | null;
        /** Multi-correct only: every correct stored option index. */
        correctOptions?: number[] | undefined;
      }
  );

/**
 * Copy, never cast. Constructs fresh audience objects from the full quiz and
 * drops every answer field. `Quiz` is structurally assignable to `AudienceQuiz`
 * only through this function, which is what makes the redaction real.
 */
export function toAudienceQuiz(quiz: Quiz): AudienceQuiz {
  return {
    title: quiz.title,
    themes: quiz.themes.map((theme) => ({
      name: theme.name,
      questions: theme.questions.map((question) => {
        // Unsupported content is never playable, so it can never be projected.
        if (question.type === "unsupported") throw new Error("unsupported question projected");
        if (question.type === "choice" || question.type === "multi") {
          return { type: question.type, text: question.text, options: [...question.options] };
        }
        return { type: "text", text: question.text, options: [] };
      }),
    })),
  };
}

export function idleView(
  sessionId: string,
  seq = 0,
  themeMode: "dark" | "light" = "dark",
): SessionView {
  return {
    sessionId,
    seq,
    stage: "idle",
    quiz: null,
    quizId: "",
    teams: [],
    currentTeamId: null,
    answered: [],
    open: null,
    pickedOption: null,
    value: 0,
    totalQuestions: 0,
    themeMode,
    backgroundImage: "",
    backgroundDim: 0.6,
    backgroundColor: "",
    accentColor: "",
    focusColor: "",
    panelOpacity: 0.96,
    presenterScale: 1,
    reducedMotion: false,
    language: "ru",
    timerDuration: 0,
    timerEndsAt: null,
    timerStartsAt: null,
    timerRemaining: 0,
    timerRunning: false,
    verdict: null,
    reveal: false,
  };
}
