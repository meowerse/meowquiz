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
import { grade } from "./grading";

export interface UndoRecord {
  themeIndex: number;
  questionIndex: number;
  teamId: string;
  awarded: number;
}

/** Who resolved a question and for how many points; kept for archived teams' history. */
export interface AnswerRecord {
  themeIndex: number;
  questionIndex: number;
  teamId: string;
  awarded: number;
}

/** Compact game state without the quiz content; the checkpoint envelope references an immutable snapshot. */
export interface SessionCheckpoint {
  version: 1;
  sessionId: string;
  quizId: string;
  quizRevision: string;
  teams: Team[];
  answered: string[];
  currentTeamId: string;
  open: { themeIndex: number; questionIndex: number } | null;
  reveal: boolean;
  pickedOption: number | null;
  pickedOptions?: number[];
  timerDuration: number;
  timerDeadline: number | null;
  timerRemainingMs: number;
  lastUndo?: UndoRecord;
  answerHistory?: AnswerRecord[];
  timerStartsAt?: number | null;
  updatedAt: number;
}

const QUIZ_REVISION = /^[a-f0-9]{64}$/;

/** Lowercase SHA-256 content-address token used in a checkpoint and as its snapshot file name. */
export function isQuizRevision(value: unknown): value is string {
  return typeof value === "string" && QUIZ_REVISION.test(value);
}

export interface SessionState {
  schema: 1;
  sessionId: string;
  quizId: string;
  quiz: QuizWire;
  teams: Team[];
  answered: string[];
  currentTeamId: string;
  /** Open question, so a reload resumes mid-question instead of the board. */
  open: { themeIndex: number; questionIndex: number } | null;
  reveal: boolean;
  pickedOption: number | null;
  /** Multi-correct selections (stored option indexes); absent in older saves. */
  pickedOptions?: number[];
  /** Optional host-controlled countdown, persisted across reloads. */
  timerDuration?: number;
  timerDeadline?: number | null;
  timerRemainingMs?: number;
  /** Last resolution, so undo survives a reload and a Durable Object rebuild. */
  lastUndo?: UndoRecord;
  /** Resolved answers attributed to stable team ids; old saves load with an empty list. */
  answerHistory?: AnswerRecord[];
  /** Autostart read-delay end; absent in older saves. */
  timerStartsAt?: number | null;
  updatedAt: number;
}

export function questionKey(themeIndex: number, questionIndex: number): string {
  return `${themeIndex}:${questionIndex}`;
}

/** A team has participation history once it scored, answered, or is referenced by undo. */
export function teamHasHistory(
  team: Pick<Team, "id" | "score">,
  history: readonly AnswerRecord[] = [],
  lastUndo?: Pick<UndoRecord, "teamId"> | null,
): boolean {
  return (
    team.score !== 0 ||
    history.some((record) => record.teamId === team.id) ||
    lastUndo?.teamId === team.id
  );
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

/** Deterministic, never-reused-while-present ids make old saves stable across reloads. */
function nextTeamId(teams: readonly Team[]): string {
  const used = new Set(teams.map((team) => team.id));
  let n = 1;
  while (used.has(`team-${n}`)) n += 1;
  return `team-${n}`;
}

function nextColorIndex(teams: readonly Team[]): number {
  const used = new Set(teams.map((team) => team.colorIndex));
  for (let i = 0; i < QUIZ_LIMITS.maxTeams; i += 1) {
    if (!used.has(i)) return i;
  }
  return teams.length % QUIZ_LIMITS.maxTeams;
}

export class GameSession {
  readonly quiz: Quiz;
  readonly sessionId: string;
  teams: Team[];
  answered: Set<string>;
  answerHistory: AnswerRecord[] = [];
  currentTeamId: string;
  open: { themeIndex: number; questionIndex: number } | null = null;
  reveal = false;
  pickedOption: number | null = null;
  pickedOptions: number[] = [];
  timerDuration = 0;
  timerDeadline: number | null = null;
  timerRemainingMs = 0;
  /** Autostart: end of the visible read-delay; null when manual or already running. */
  timerStartsAt: number | null = null;
  private lastUndo: UndoRecord | null = null;

  private constructor(
    quiz: Quiz,
    teams: Team[],
    sessionId: string,
    answered: string[],
    currentTeamId: string,
  ) {
    this.quiz = quiz;
    this.sessionId = sessionId;
    this.teams = teams;
    this.answered = new Set(answered);
    this.currentTeamId = currentTeamId;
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
      teams.push({
        id: `team-${index + 1}`,
        name: uniqueName(candidate, used),
        score: 0,
        colorIndex: index,
      });
    }
    return new GameSession(quiz, teams, sessionId, [], teams[0]?.id ?? "team-1");
  }

  get activeTeams(): Team[] {
    return this.teams.filter((team) => !team.archived);
  }

  get archivedTeams(): Team[] {
    return this.teams.filter((team) => team.archived === true);
  }

  /** Derived legacy accessor; new state, commands and views use `currentTeamId`. */
  get currentTeamIndex(): number {
    return this.activeTeams.findIndex((team) => team.id === this.currentTeamId);
  }

  team(teamId: string): Team | undefined {
    return this.teams.find((team) => team.id === teamId);
  }

  hasTeamHistory(teamId: string): boolean {
    const team = this.team(teamId);
    return team ? teamHasHistory(team, this.answerHistory, this.lastUndo) : false;
  }

  /** Starts a fresh game on the same quiz: drops archived teams, keeps active ids/names/colours. */
  restart(): void {
    this.teams = this.teams.filter((team) => !team.archived);
    for (const team of this.teams) team.score = 0;
    while (this.teams.length < QUIZ_LIMITS.minTeams) {
      if (!this.addTeam()) break;
    }
    this.answered.clear();
    this.answerHistory = [];
    this.lastUndo = null;
    this.currentTeamId = this.teams[0]?.id ?? this.currentTeamId;
    this.clearTimer();
    this.clearOpen();
  }

  /** Fresh-game copy: new session identity, active teams reset and archived teams dropped. */
  restarted(): GameSession {
    const teams: Team[] = this.activeTeams.map(({ id, name, colorIndex }) => ({
      id,
      name,
      score: 0,
      colorIndex,
    }));
    while (teams.length < QUIZ_LIMITS.minTeams) {
      const finalName = uniqueName(
        t("team.default", { index: teams.length + 1 }),
        new Set(teams.map((team) => team.name.toLowerCase())),
      );
      teams.push({
        id: nextTeamId(teams),
        name: finalName,
        score: 0,
        colorIndex: nextColorIndex(teams),
      });
    }
    return new GameSession(this.quiz, teams, newSessionId(), [], teams[0]?.id ?? "team-1");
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
    return this.teams.find((team) => team.id === this.currentTeamId && !team.archived) ?? null;
  }

  get currentQuestion(): PlayableQuestion | null {
    if (!this.open) return null;
    return questionAt(this.quiz, this.open.themeIndex, this.open.questionIndex);
  }

  /** Exact-set verdict of the recorded pick after reveal; null when there is no machine-graded pick. */
  get pickedCorrect(): boolean | null {
    const question = this.currentQuestion;
    if (!question || !this.reveal) return null;
    if (question.type === "choice")
      return this.pickedOption === null ? null : grade(question, this.pickedOption);
    if (question.type === "multi")
      return this.pickedOptions.length === 0 ? null : grade(question, this.pickedOptions);
    return null;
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
    this.pickedOptions = [];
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

  /** Choice mode: records one pick; multi mode: accepts the complete set (compatibility alias). */
  pickOption(index: number | readonly number[]): boolean {
    if (typeof index !== "number") return this.pickOptions(index);
    const question = this.currentQuestion;
    if (!question || !isChoice(question)) return false;
    if (!Number.isInteger(index) || index < 0 || index >= question.options.length) return false;
    this.pickedOption = index;
    this.reveal = true;
    return true;
  }

  /** Multi-correct: toggle one option in the team's set without revealing the answer. */
  toggleOption(index: number): boolean {
    const question = this.currentQuestion;
    if (!question || question.type !== "multi" || this.reveal) return false;
    if (!Number.isInteger(index) || index < 0 || index >= question.options.length) return false;
    this.pickedOptions = this.pickedOptions.includes(index)
      ? this.pickedOptions.filter((item) => item !== index)
      : [...this.pickedOptions, index].toSorted((a, b) => a - b);
    return true;
  }

  /** Multi-correct: record the team's complete set and reveal the verdict. */
  pickOptions(indexes: readonly number[]): boolean {
    const question = this.currentQuestion;
    if (!question || question.type !== "multi" || this.reveal || indexes.length === 0) return false;
    const seen = new Set<number>();
    for (const index of indexes) {
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= question.options.length ||
        seen.has(index)
      ) {
        return false;
      }
      seen.add(index);
    }
    this.pickedOptions = [...indexes].toSorted((a, b) => a - b);
    this.reveal = true;
    return true;
  }

  cancelQuestion(): void {
    this.clearOpen();
  }

  /** Next active team after `index` in turn order, wrapping around. */
  private nextActiveAfter(index: number): Team | null {
    for (let step = 1; step <= this.teams.length; step += 1) {
      const candidate = this.teams[(index + step) % this.teams.length];
      if (candidate && !candidate.archived) return candidate;
    }
    return null;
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
    this.answerHistory.push({
      themeIndex: this.open.themeIndex,
      questionIndex: this.open.questionIndex,
      teamId: team.id,
      awarded,
    });
    this.lastUndo = {
      themeIndex: this.open.themeIndex,
      questionIndex: this.open.questionIndex,
      teamId: team.id,
      awarded,
    };
    const next = this.nextActiveAfter(this.teams.indexOf(team));
    if (next) this.currentTeamId = next.id;
    this.clearOpen();
    return awarded;
  }

  canUndo(): boolean {
    if (!this.lastUndo) return false;
    if (!this.team(this.lastUndo.teamId)) return false;
    return this.answered.has(questionKey(this.lastUndo.themeIndex, this.lastUndo.questionIndex));
  }

  undoLastResolution(): boolean {
    if (!this.lastUndo || !this.canUndo()) return false;
    const record = this.lastUndo;
    const team = this.team(record.teamId);
    if (team) team.score -= record.awarded;
    this.answered.delete(questionKey(record.themeIndex, record.questionIndex));
    for (let index = this.answerHistory.length - 1; index >= 0; index -= 1) {
      const entry = this.answerHistory[index];
      if (
        entry &&
        entry.themeIndex === record.themeIndex &&
        entry.questionIndex === record.questionIndex &&
        entry.teamId === record.teamId
      ) {
        this.answerHistory.splice(index, 1);
        break;
      }
    }
    if (team && !team.archived) {
      this.currentTeamId = team.id;
    } else {
      const fromIndex = team
        ? this.teams.indexOf(team)
        : this.teams.findIndex((candidate) => candidate.id === this.currentTeamId);
      const next = fromIndex >= 0 ? this.nextActiveAfter(fromIndex) : null;
      if (next) this.currentTeamId = next.id;
    }
    this.lastUndo = null;
    this.clearOpen();
    return true;
  }

  adjustTeamScore(teamId: string, delta: number): boolean {
    const team = this.teams.find((candidate) => candidate.id === teamId && !candidate.archived);
    if (!team || !Number.isFinite(delta)) return false;
    team.score += Math.trunc(delta);
    return true;
  }

  /** Host override: the next answer belongs to this team. */
  setCurrentTeam(teamId: string): boolean {
    if (typeof teamId !== "string") return false;
    const team = this.teams.find((candidate) => candidate.id === teamId && !candidate.archived);
    if (!team) return false;
    this.currentTeamId = team.id;
    return true;
  }

  /** Adds an active team at the end of turn order. `name` omitted picks the next default. */
  addTeam(name?: string): Team | null {
    if (this.teams.length >= QUIZ_LIMITS.maxTeams) return null;
    let finalName: string;
    if (name === undefined) {
      finalName = uniqueName(
        t("team.default", { index: this.teams.length + 1 }),
        new Set(this.teams.map((team) => team.name.toLowerCase())),
      );
    } else {
      const cleaned = cleanText(name);
      if (!cleaned) return null;
      if (this.teams.some((team) => team.name.toLowerCase() === cleaned.toLowerCase())) return null;
      finalName = cleaned;
    }
    const team: Team = {
      id: nextTeamId(this.teams),
      name: finalName,
      score: 0,
      colorIndex: nextColorIndex(this.teams),
    };
    this.teams.push(team);
    return team;
  }

  renameTeam(teamId: string, name: string): boolean {
    const team = this.teams.find((candidate) => candidate.id === teamId && !candidate.archived);
    if (!team) return false;
    const cleaned = cleanText(name);
    if (!cleaned) return false;
    if (
      this.teams.some(
        (candidate) =>
          candidate.id !== teamId && candidate.name.toLowerCase() === cleaned.toLowerCase(),
      )
    ) {
      return false;
    }
    team.name = cleaned;
    return true;
  }

  setTeamColor(teamId: string, colorIndex: number): boolean {
    const team = this.teams.find((candidate) => candidate.id === teamId && !candidate.archived);
    if (!team) return false;
    if (!Number.isInteger(colorIndex) || colorIndex < 0 || colorIndex >= QUIZ_LIMITS.maxTeams) {
      return false;
    }
    team.colorIndex = colorIndex;
    return true;
  }

  /** Swaps a team with its nearest active neighbour; the current team id never changes. */
  moveTeam(teamId: string, direction: "up" | "down"): boolean {
    if (direction !== "up" && direction !== "down") return false;
    const index = this.teams.findIndex((team) => team.id === teamId && !team.archived);
    if (index < 0) return false;
    const step = direction === "up" ? -1 : 1;
    for (let cursor = index + step; cursor >= 0 && cursor < this.teams.length; cursor += step) {
      const other = this.teams[cursor];
      if (!other || other.archived) continue;
      const current = this.teams[index];
      if (!current) return false;
      this.teams[index] = other;
      this.teams[cursor] = current;
      return true;
    }
    return false;
  }

  /** Only a team with no participation history can be removed; keeps at least two teams and one active. */
  removeTeam(teamId: string): boolean {
    const index = this.teams.findIndex((team) => team.id === teamId);
    const team = this.teams[index];
    if (!team || team.archived) return false;
    if (this.teams.length <= QUIZ_LIMITS.minTeams) return false;
    if (this.activeTeams.length <= 1) return false;
    if (this.hasTeamHistory(teamId)) return false;
    this.teams.splice(index, 1);
    if (this.currentTeamId === teamId) {
      const next = this.activeTeams[0];
      if (next) this.currentTeamId = next.id;
    }
    return true;
  }

  /** Hides a team that has history; its records stay in the session for restore. */
  archiveTeam(teamId: string): boolean {
    const index = this.teams.findIndex((team) => team.id === teamId);
    const team = this.teams[index];
    if (!team || team.archived) return false;
    if (!this.hasTeamHistory(teamId)) return false;
    if (this.activeTeams.length <= 1) return false;
    team.archived = true;
    if (this.currentTeamId === teamId) {
      const next = this.nextActiveAfter(index) ?? this.activeTeams[0];
      if (next) this.currentTeamId = next.id;
    }
    return true;
  }

  restoreTeam(teamId: string): boolean {
    const team = this.team(teamId);
    if (!team || !team.archived) return false;
    delete team.archived;
    if (!this.currentTeam) {
      const first = this.activeTeams[0];
      if (first) this.currentTeamId = first.id;
    }
    return true;
  }

  rankedTeams(): Team[] {
    return this.activeTeams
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

  private stateFields(now: number) {
    return {
      teams: this.teams.map((team) => ({
        id: team.id,
        name: team.name,
        score: team.score,
        colorIndex: team.colorIndex,
        ...(team.archived ? { archived: true } : {}),
      })),
      answered: [...this.answered].toSorted(),
      currentTeamId: this.currentTeamId,
      open: this.open ? { ...this.open } : null,
      reveal: this.reveal,
      pickedOption: this.pickedOption,
      pickedOptions: [...this.pickedOptions],
      timerDuration: this.timerDuration,
      timerDeadline: this.timerDeadline,
      timerRemainingMs: this.timerRemainingMs,
      ...(this.lastUndo ? { lastUndo: { ...this.lastUndo } } : {}),
      answerHistory: this.answerHistory.map((record) => ({ ...record })),
      timerStartsAt: this.timerStartsAt,
      updatedAt: now,
    };
  }

  toState(now = Date.now()): SessionState {
    return {
      schema: 1,
      sessionId: this.sessionId,
      quizId: this.quiz.id,
      quiz: serializeQuiz(this.quiz),
      ...this.stateFields(now),
    };
  }

  /** Compact save state: no quiz content, only the content revision it is pinned to. */
  toCheckpoint(quizRevision: string, now = Date.now()): SessionCheckpoint {
    if (!isQuizRevision(quizRevision)) throw new Error("invalid quiz revision");
    return {
      version: 1,
      sessionId: this.sessionId,
      quizId: this.quiz.id,
      quizRevision,
      ...this.stateFields(now),
    };
  }

  /** Legacy session with embedded quiz. */
  static fromState(raw: unknown): GameSession | null {
    if (typeof raw !== "object" || raw === null) return null;
    if ((raw as { deleted?: unknown }).deleted === true) return null;
    const state = raw as Partial<SessionState> & {
      currentTeamIndex?: unknown;
      lastUndo?: Record<string, unknown>;
    };
    if (state.schema !== 1) return null;
    if (typeof state.sessionId !== "string" || typeof state.quizId !== "string") return null;
    const quiz = parseQuiz(state.quiz, state.quizId);
    if (validateStructure(quiz).length > 0) return null;
    return GameSession.hydrate(state.sessionId, state, quiz);
  }

  /** New checkpoint plus its pinned quiz content. */
  static fromCheckpoint(raw: unknown, quiz: Quiz): GameSession | null {
    if (typeof raw !== "object" || raw === null) return null;
    if ((raw as { deleted?: unknown }).deleted === true) return null;
    const checkpoint = raw as Partial<SessionCheckpoint>;
    if (checkpoint.version !== 1) return null;
    if (typeof checkpoint.sessionId !== "string" || typeof checkpoint.quizId !== "string") {
      return null;
    }
    if (!isQuizRevision(checkpoint.quizRevision)) return null;
    if (typeof quiz !== "object" || quiz === null || quiz.id !== checkpoint.quizId) return null;
    if (validateStructure(quiz).length > 0) return null;
    return GameSession.hydrate(checkpoint.sessionId, checkpoint, quiz);
  }

  private static hydrate(
    sessionId: string,
    state: {
      teams?: unknown;
      currentTeamId?: unknown;
      currentTeamIndex?: unknown;
      answered?: unknown;
      answerHistory?: unknown;
      open?: unknown;
      reveal?: unknown;
      pickedOption?: unknown;
      pickedOptions?: unknown;
      timerDuration?: unknown;
      timerDeadline?: unknown;
      timerRemainingMs?: unknown;
      timerStartsAt?: unknown;
      lastUndo?: unknown;
    },
    quiz: Quiz,
  ): GameSession | null {
    if (
      !Array.isArray(state.teams) ||
      state.teams.length < QUIZ_LIMITS.minTeams ||
      state.teams.length > QUIZ_LIMITS.maxTeams
    ) {
      return null;
    }
    const teams: Team[] = [];
    const usedIds = new Set<string>();
    for (const [index, item] of state.teams.entries()) {
      if (typeof item !== "object" || item === null) return null;
      const team = item as Partial<Team> & { archived?: unknown };
      if (typeof team.name !== "string" || !team.name.trim()) return null;
      let id = typeof team.id === "string" && team.id.trim().length > 0 ? team.id.trim() : "";
      if (!id || usedIds.has(id)) {
        id = `team-${index + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) {
          id = `team-${index + 1}-${suffix}`;
          suffix += 1;
        }
      }
      usedIds.add(id);
      const colorIndex =
        Number.isInteger(team.colorIndex) &&
        typeof team.colorIndex === "number" &&
        team.colorIndex >= 0 &&
        team.colorIndex < QUIZ_LIMITS.maxTeams
          ? team.colorIndex
          : index % QUIZ_LIMITS.maxTeams;
      teams.push({
        id,
        name: team.name,
        score: typeof team.score === "number" && Number.isFinite(team.score) ? team.score : 0,
        colorIndex,
        ...(team.archived === true ? { archived: true } : {}),
      });
    }
    const active = teams.filter((team) => !team.archived);
    if (active.length === 0) return null;

    let current = active.find((team) => state.currentTeamId === team.id);
    if (!current && state.currentTeamId === undefined && state.currentTeamId !== null) {
      // Old saves carried only `currentTeamIndex`: map it to the deterministic id above.
      if (typeof state.currentTeamIndex === "number" && Number.isInteger(state.currentTeamIndex)) {
        const candidate = teams[state.currentTeamIndex];
        if (candidate && !candidate.archived) current = candidate;
      }
    }
    current ??= active[0];
    if (!current) return null;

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
    const session = new GameSession(quiz, teams, sessionId, answered, current.id);
    const answeredSet = new Set(answered);
    session.currentTeamId = current.id;

    if (Array.isArray(state.answerHistory)) {
      for (const rawRecord of state.answerHistory) {
        if (typeof rawRecord !== "object" || rawRecord === null) continue;
        const record = rawRecord as Partial<AnswerRecord>;
        if (
          typeof record.themeIndex !== "number" ||
          typeof record.questionIndex !== "number" ||
          typeof record.teamId !== "string" ||
          typeof record.awarded !== "number" ||
          !Number.isInteger(record.themeIndex) ||
          !Number.isInteger(record.questionIndex) ||
          !Number.isInteger(record.awarded) ||
          record.awarded < 0 ||
          !teams.some((team) => team.id === record.teamId) ||
          !answeredSet.has(questionKey(record.themeIndex, record.questionIndex))
        ) {
          continue;
        }
        session.answerHistory.push({
          themeIndex: record.themeIndex,
          questionIndex: record.questionIndex,
          teamId: record.teamId,
          awarded: record.awarded,
        });
      }
    }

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
        if (question?.type === "multi" && Array.isArray(state.pickedOptions)) {
          const seen = new Set<number>();
          const picked: number[] = [];
          let valid = true;
          for (const item of state.pickedOptions) {
            if (
              typeof item !== "number" ||
              !Number.isInteger(item) ||
              item < 0 ||
              item >= question.options.length ||
              seen.has(item)
            ) {
              valid = false;
              break;
            }
            seen.add(item);
            picked.push(item);
          }
          if (valid) session.pickedOptions = picked.toSorted((a, b) => a - b);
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
    const rawUndo = state.lastUndo;
    if (typeof rawUndo === "object" && rawUndo !== null) {
      const undo = rawUndo as Record<string, unknown>;
      let undoTeamId: string | undefined;
      if (typeof undo["teamId"] === "string") {
        undoTeamId = undo["teamId"];
      } else if (Number.isInteger(undo["teamIndex"]) && typeof undo["teamIndex"] === "number") {
        // Legacy positional undo record: resolve it to the stable id on load.
        undoTeamId = teams[undo["teamIndex"]]?.id;
      }
      const targetTeam = undoTeamId ? teams.find((team) => team.id === undoTeamId) : undefined;
      if (
        targetTeam &&
        typeof undo["themeIndex"] === "number" &&
        typeof undo["questionIndex"] === "number" &&
        Number.isInteger(undo["themeIndex"]) &&
        Number.isInteger(undo["questionIndex"]) &&
        typeof undo["awarded"] === "number" &&
        Number.isInteger(undo["awarded"]) &&
        undo["awarded"] >= 0 &&
        session.answered.has(questionKey(undo["themeIndex"], undo["questionIndex"]))
      ) {
        session.lastUndo = {
          themeIndex: undo["themeIndex"],
          questionIndex: undo["questionIndex"],
          teamId: targetTeam.id,
          awarded: undo["awarded"],
        };
      }
    }
    return session;
  }

  private clearOpen(): void {
    this.open = null;
    this.reveal = false;
    this.pickedOption = null;
    this.pickedOptions = [];
    this.clearTimer();
  }
}
