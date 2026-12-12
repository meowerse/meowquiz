import { QUIZ_LIMITS, type PlayableQuestion, type Quiz, type QuizWire } from "../contracts/quiz";
import type { Stage, Team } from "../contracts/session";
import { newSessionId } from "./ids";
import { cleanText } from "./text";
import {
  isChoice,
  parseQuiz,
  questionAt,
  serializeQuiz,
  totalQuestions,
  validateStructure,
} from "./quiz";
import { t } from "../i18n";

export interface UndoRecord {
  themeIndex: number;
  questionIndex: number;
  teamIndex: number;
  awarded: number;
}

export interface SessionState {
  schema: 1;
  sessionId: string;
  quizId: string;
  quiz: QuizWire;
  teams: Team[];
  answered: string[];
  currentTeamIndex: number;
  /** Open question, so a reload resumes mid-question instead of the board. */
  open: { themeIndex: number; questionIndex: number } | null;
  reveal: boolean;
  pickedOption: number | null;
  /** Optional host-controlled countdown, persisted across reloads. */
  timerDuration?: number;
  timerDeadline?: number | null;
  timerRemainingMs?: number;
  /** Last resolution, so undo survives a reload and a Durable Object rebuild. */
  lastUndo?: UndoRecord;
  /** Autostart read-delay end; absent in older saves. */
  timerStartsAt?: number | null;
  updatedAt: number;
}

export function questionKey(themeIndex: number, questionIndex: number): string {
  return `${themeIndex}:${questionIndex}`;
}

function uniqueName(base: string, used: Set<string>): string {
  let name = base;
  let suffix = 2;
  while (used.has(name.toLowerCase())) {
    name = `${base} (${suffix})`;
    suffix += 1;
  }
  used.add(name.toLowerCase());
  return name;
}

export class GameSession {
  readonly quiz: Quiz;
  readonly sessionId: string;
  teams: Team[];
  answered: Set<string>;
  currentTeamIndex: number;
  open: { themeIndex: number; questionIndex: number } | null = null;
  reveal = false;
  pickedOption: number | null = null;
  timerDuration = 0;
  timerDeadline: number | null = null;
  timerRemainingMs = 0;
  /** Autostart: end of the visible read-delay; null when manual or already running. */
  timerStartsAt: number | null = null;
  private lastUndo: UndoRecord | null = null;

  private constructor(quiz: Quiz, teams: Team[], sessionId: string, answered: string[]) {
    this.quiz = quiz;
    this.sessionId = sessionId;
    this.teams = teams;
    this.answered = new Set(answered);
    this.currentTeamIndex = 0;
  }

  static create(quiz: Quiz, names: string[], sessionId = newSessionId()): GameSession {
    const used = new Set<string>();
    const count = Math.min(
      Math.max(names.length || QUIZ_LIMITS.minTeams, QUIZ_LIMITS.minTeams),
      QUIZ_LIMITS.maxTeams,
    );
    const teams: Team[] = [];
    for (let index = 0; index < count; index += 1) {
      const candidate = cleanText(names[index] ?? "") || t("team.default", { index: index + 1 });
      teams.push({ name: uniqueName(candidate, used), score: 0, colorIndex: index });
    }
    return new GameSession(quiz, teams, sessionId, []);
  }

  restart(): void {
    for (const team of this.teams) team.score = 0;
    this.answered.clear();
    this.lastUndo = null;
    this.currentTeamIndex = 0;
    this.clearTimer();
    this.clearOpen();
  }

  /** Host ends the game early: every remaining cell is marked played. */
  finishEarly(): void {
    this.quiz.themes.forEach((theme, themeIndex) => {
      theme.questions.forEach((_, questionIndex) => {
        this.answered.add(questionKey(themeIndex, questionIndex));
      });
    });
    this.lastUndo = null;
    this.clearOpen();
  }

  get totalQuestions(): number {
    return totalQuestions(this.quiz);
  }

  get answeredCount(): number {
    return this.answered.size;
  }

  get stage(): Stage {
    if (this.open) return "question";
    if (this.isFinished()) return "results";
    return "board";
  }

  get currentTeam(): Team | null {
    return this.teams[this.currentTeamIndex] ?? null;
  }

  get currentQuestion(): PlayableQuestion | null {
    if (!this.open) return null;
    return questionAt(this.quiz, this.open.themeIndex, this.open.questionIndex);
  }

  get currentThemeName(): string {
    if (!this.open) return "";
    return this.quiz.themes[this.open.themeIndex]?.name ?? "";
  }

  currentValue(): number {
    if (!this.open) return 0;
    return (this.open.questionIndex + 1) * QUIZ_LIMITS.pointsPerStep;
  }

  isAnswered(themeIndex: number, questionIndex: number): boolean {
    return this.answered.has(questionKey(themeIndex, questionIndex));
  }

  isFinished(): boolean {
    return this.totalQuestions > 0 && this.answered.size >= this.totalQuestions;
  }

  openQuestion(themeIndex: number, questionIndex: number): boolean {
    if (this.isAnswered(themeIndex, questionIndex)) return false;
    if (questionAt(this.quiz, themeIndex, questionIndex) === null) return false;
    this.open = { themeIndex, questionIndex };
    this.reveal = false;
    this.pickedOption = null;
    this.clearTimer();
    return true;
  }

  /** Starts the optional countdown for the open question. */
  startTimer(seconds: number, now = Date.now()): boolean {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 300) return false;
    this.timerDuration = Math.round(seconds);
    this.timerRemainingMs = this.timerDuration * 1000;
    this.timerDeadline = now + this.timerRemainingMs;
    this.timerStartsAt = null;
    return true;
  }

  /** Autostart: show the full duration, wait `delayMs` for the host to read, then run. */
  armTimer(seconds: number, delayMs: number, now = Date.now()): boolean {
    if (!this.startTimer(seconds, now)) return false;
    this.timerDeadline = null;
    this.timerStartsAt = now + Math.max(0, delayMs);
    return true;
  }

  /** Moves a finished read-delay into a running countdown; true when state changed. */
  tickTimer(now = Date.now()): boolean {
    if (this.timerStartsAt === null || now < this.timerStartsAt) return false;
    this.timerDeadline = this.timerStartsAt + this.timerRemainingMs;
    this.timerStartsAt = null;
    return true;
  }

  get timerWaiting(): boolean {
    return this.timerStartsAt !== null;
  }

  pauseTimer(now = Date.now()): void {
    this.timerStartsAt = null;
    if (this.timerDeadline === null) return;
    this.timerRemainingMs = Math.max(0, this.timerDeadline - now);
    this.timerDeadline = null;
  }

  resumeTimer(now = Date.now()): boolean {
    this.timerStartsAt = null;
    if (this.timerDeadline !== null || this.timerRemainingMs <= 0) return false;
    this.timerDeadline = now + this.timerRemainingMs;
    return true;
  }

  resetTimer(): void {
    this.timerStartsAt = null;
    this.timerDeadline = null;
    this.timerRemainingMs = this.timerDuration * 1000;
  }

  clearTimer(): void {
    this.timerDuration = 0;
    this.timerDeadline = null;
    this.timerRemainingMs = 0;
    this.timerStartsAt = null;
  }

  get timerRunning(): boolean {
    return this.timerDeadline !== null;
  }

  timerRemaining(now = Date.now()): number {
    const raw =
      this.timerDeadline === null ? this.timerRemainingMs : Math.max(0, this.timerDeadline - now);
    return Math.min(raw, this.timerDuration * 1000);
  }

  /** Text mode: the host exposes the answer colour-free, on purpose. */
  revealAnswer(): void {
    this.reveal = true;
  }

  /** Choice mode: the host records the team's pick and reveals the verdict. */
  pickOption(index: number): boolean {
    const question = this.currentQuestion;
    if (!question || !isChoice(question)) return false;
    if (!Number.isInteger(index) || index < 0 || index >= question.options.length) return false;
    this.pickedOption = index;
    this.reveal = true;
    return true;
  }

  cancelQuestion(): void {
    this.clearOpen();
  }

  /** Marks the question played, awards points, passes the turn. */
  resolve(correct: boolean): number {
    if (!this.open) return 0;
    const team = this.currentTeam;
    if (!team) return 0;
    const key = questionKey(this.open.themeIndex, this.open.questionIndex);
    if (this.answered.has(key)) return 0;

    const awarded = correct ? this.currentValue() : 0;
    if (awarded > 0) team.score += awarded;
    this.answered.add(key);
    this.lastUndo = {
      themeIndex: this.open.themeIndex,
      questionIndex: this.open.questionIndex,
      teamIndex: this.currentTeamIndex,
      awarded,
    };
    this.currentTeamIndex = (this.currentTeamIndex + 1) % this.teams.length;
    this.clearOpen();
    return awarded;
  }

  canUndo(): boolean {
    if (!this.lastUndo) return false;
    return this.answered.has(questionKey(this.lastUndo.themeIndex, this.lastUndo.questionIndex));
  }

  undoLastResolution(): boolean {
    if (!this.lastUndo || !this.canUndo()) return false;
    const record = this.lastUndo;
    const team = this.teams[record.teamIndex];
    if (team) team.score -= record.awarded;
    this.answered.delete(questionKey(record.themeIndex, record.questionIndex));
    this.currentTeamIndex = record.teamIndex;
    this.lastUndo = null;
    this.clearOpen();
    return true;
  }

  adjustTeamScore(teamIndex: number, delta: number): boolean {
    const team = this.teams[teamIndex];
    if (!team || !Number.isFinite(delta)) return false;
    team.score += Math.trunc(delta);
    return true;
  }

  /** Host override: the next answer belongs to this team. */
  setCurrentTeam(teamIndex: number): boolean {
    if (!Number.isInteger(teamIndex) || !this.teams[teamIndex]) return false;
    this.currentTeamIndex = teamIndex;
    return true;
  }

  rankedTeams(): Team[] {
    return this.teams
      .map((team, index) => ({ team, index }))
      .toSorted((a, b) => b.team.score - a.team.score || a.index - b.index)
      .map((entry) => entry.team);
  }

  get winner(): Team | null {
    return this.rankedTeams()[0] ?? null;
  }

  get isTie(): boolean {
    const ranked = this.rankedTeams();
    return ranked.length > 1 && ranked[0]?.score === ranked[1]?.score;
  }

  toState(now = Date.now()): SessionState {
    return {
      schema: 1,
      sessionId: this.sessionId,
      quizId: this.quiz.id,
      quiz: serializeQuiz(this.quiz),
      teams: this.teams.map((team) => ({ ...team })),
      answered: [...this.answered].toSorted(),
      currentTeamIndex: this.currentTeamIndex,
      open: this.open ? { ...this.open } : null,
      reveal: this.reveal,
      pickedOption: this.pickedOption,
      timerDuration: this.timerDuration,
      timerDeadline: this.timerDeadline,
      timerRemainingMs: this.timerRemainingMs,
      ...(this.lastUndo ? { lastUndo: { ...this.lastUndo } } : {}),
      timerStartsAt: this.timerStartsAt,
      updatedAt: now,
    };
  }

  static fromState(raw: unknown): GameSession | null {
    if (typeof raw !== "object" || raw === null) return null;
    if ((raw as { deleted?: unknown }).deleted === true) return null;
    const state = raw as Partial<SessionState>;
    if (state.schema !== 1) return null;
    if (typeof state.sessionId !== "string" || typeof state.quizId !== "string") return null;
    if (
      !Array.isArray(state.teams) ||
      state.teams.length < QUIZ_LIMITS.minTeams ||
      state.teams.length > QUIZ_LIMITS.maxTeams
    ) {
      return null;
    }
    const teams: Team[] = [];
    for (const [index, item] of state.teams.entries()) {
      if (typeof item !== "object" || item === null) return null;
      const team = item as Partial<Team>;
      if (typeof team.name !== "string" || !team.name.trim()) return null;
      teams.push({
        name: team.name,
        score: typeof team.score === "number" && Number.isFinite(team.score) ? team.score : 0,
        colorIndex: index,
      });
    }
    const quiz = parseQuiz(state.quiz, state.quizId);
    if (validateStructure(quiz).length > 0) return null;
    const answered = Array.isArray(state.answered)
      ? state.answered.filter((key): key is string => {
          if (typeof key !== "string") return false;
          const parts = key.split(":");
          const themeText = parts[0];
          const questionText = parts[1];
          if (themeText === undefined || questionText === undefined) return false;
          const themeIndex = Number(themeText);
          const questionIndex = Number(questionText);
          return (
            Number.isInteger(themeIndex) &&
            Number.isInteger(questionIndex) &&
            questionAt(quiz, themeIndex, questionIndex) !== null
          );
        })
      : [];
    const session = new GameSession(quiz, teams, state.sessionId, answered);
    session.currentTeamIndex = Math.min(
      Math.max(Number.isInteger(state.currentTeamIndex) ? Number(state.currentTeamIndex) : 0, 0),
      teams.length - 1,
    );

    const rawOpen = state.open;
    if (typeof rawOpen === "object" && rawOpen !== null) {
      const themeIndex = (rawOpen as { themeIndex?: unknown }).themeIndex;
      const questionIndex = (rawOpen as { questionIndex?: unknown }).questionIndex;
      if (
        Number.isInteger(themeIndex) &&
        Number.isInteger(questionIndex) &&
        typeof themeIndex === "number" &&
        typeof questionIndex === "number" &&
        questionAt(quiz, themeIndex, questionIndex) &&
        !session.answered.has(questionKey(themeIndex, questionIndex))
      ) {
        session.open = { themeIndex, questionIndex };
        session.reveal = state.reveal === true;
        const rawPick = state.pickedOption;
        const question = questionAt(quiz, themeIndex, questionIndex);
        if (
          question?.type === "choice" &&
          Number.isInteger(rawPick) &&
          typeof rawPick === "number" &&
          rawPick >= 0 &&
          rawPick < question.options.length &&
          session.reveal
        ) {
          session.pickedOption = rawPick;
        }
        const duration = Math.min(
          Math.max(Math.round(Number(state.timerDuration ?? 0)) || 0, 0),
          300,
        );
        if (duration > 0) {
          session.timerDuration = duration;
          session.timerRemainingMs = Math.min(
            Math.max(Number(state.timerRemainingMs ?? duration * 1000) || 0, 0),
            duration * 1000,
          );
          const deadline = state.timerDeadline;
          if (typeof deadline === "number" && Number.isFinite(deadline) && deadline > 0) {
            session.timerDeadline = deadline;
          }
          const startsAt = state.timerStartsAt;
          if (session.timerDeadline === null && typeof startsAt === "number" && startsAt > 0) {
            session.timerStartsAt = Number.isFinite(startsAt) ? startsAt : null;
          }
        }
      }
    }
    const undo: Partial<UndoRecord> = state.lastUndo ?? {};
    if (
      Number.isInteger(undo.teamIndex) &&
      Number.isInteger(undo.awarded) &&
      typeof undo.themeIndex === "number" &&
      typeof undo.questionIndex === "number" &&
      typeof undo.teamIndex === "number" &&
      typeof undo.awarded === "number" &&
      undo.teamIndex >= 0 &&
      undo.teamIndex < teams.length &&
      undo.awarded >= 0 &&
      session.answered.has(questionKey(undo.themeIndex, undo.questionIndex))
    ) {
      session.lastUndo = {
        themeIndex: undo.themeIndex,
        questionIndex: undo.questionIndex,
        teamIndex: undo.teamIndex,
        awarded: undo.awarded,
      };
    }
    return session;
  }

  private clearOpen(): void {
    this.open = null;
    this.reveal = false;
    this.pickedOption = null;
    this.clearTimer();
  }
}
