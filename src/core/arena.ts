import {
  PLAYER_CAP,
  arenaIdSchema,
  hostCommandSchema,
  playerFrameSchema,
  settingsSchema,
  type ArenaSettings,
  type ArenaPhase,
  type ArenaView,
  type JoinAck,
  type AnswerAck,
  type RenameAck,
  type NameReason,
  type ResultsSnapshot,
  type StoredAnswer,
} from "../contracts/arena";
import type { ChoiceQuestion, MultiChoiceQuestion, Quiz } from "../contracts/quiz";
import { validateQuiz } from "./quiz";
import { grade, elapsedTime, speedPoints, shuffleOrder } from "./grading";
import { assignNickname, generatedName } from "./nickname";
import { buildSnapshot, ranked } from "./results";

export function arenaDefaults(preset: ArenaSettings["preset"]): ArenaSettings {
  const competition = preset === "competition";
  return {
    preset,
    speed: competition,
    shuffle: competition ? "shared" : "individual",
    names: "allow",
    language: "en",
    hideNames: false,
    showScore: competition,
    showCorrect: competition,
    showLeaderboard: competition,
    showResults: competition,
    timerDuration: 20,
    readMs: 0,
  };
}

type Player = ResultsSnapshot["participants"][number] & {
  renames: number;
  locked: boolean;
  correct: number;
  order: number[][];
  replies: Map<string, RenameAck>;
  rank: number;
  movement: number;
};
type Question = (ChoiceQuestion | MultiChoiceQuestion) & { qKey: string; base: number };
type PendingAnswer = [number | number[], number];
type Reason = ResultsSnapshot["endReason"];
type CommandResult = true | "invalid" | "phase" | "denied" | NameReason;
const graceMs = 500;

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("inconsistent arena state");
  return value;
}
export class ArenaRound {
  private phase: ArenaPhase = "lobby";
  private settings: ArenaSettings;
  private players = new Map<string, Player>();
  private commands = new Map<string, CommandResult>();
  private questions: Question[];
  private title: string;
  private revision: string;
  private seed: CryptoKey;
  private shared: number[][] = [];
  private joiningLocked = false;
  private index = -1;
  private startsAt = 0;
  private deadline = 0;
  private startedAt: number | null = null;
  private end: { at: number; reason: Reason } | null = null;
  private pending = new Map<string, PendingAnswer>();
  private answers: ResultsSnapshot["answers"] = {};
  private adjustments: ResultsSnapshot["adjustments"] = [];
  private skipped: string[] = [];
  private final: ResultsSnapshot | null = null;
  private leaders: Player[] = [];
  private constructor(quiz: Quiz, revision: string, settings: ArenaSettings, seed: CryptoKey) {
    if (validateQuiz(quiz).length || !revision || revision.length > 128)
      throw new Error("invalid quiz");
    this.title = quiz.title;
    this.revision = revision;
    this.settings = settingsSchema.parse(settings);
    this.seed = seed;
    this.questions = quiz.themes
      .flatMap((t) => t.questions)
      .map((q, i) => {
        const qKey = "q" + String(i).padStart(3, "0");
        if (q.type === "choice") {
          return {
            type: "choice",
            text: q.text,
            options: [...q.options],
            correctIndex: q.correctIndex,
            qKey,
            base: 1000,
          };
        }
        if (q.type === "multi") {
          return {
            type: "multi",
            text: q.text,
            options: [...q.options],
            correctIndexes: [...q.correctIndexes],
            qKey,
            base: 1000,
          };
        }
        throw new Error("unsupported");
      });
  }
  static async create(
    quiz: Quiz,
    revision: string,
    settings: ArenaSettings,
    roomSeed: Uint8Array<ArrayBuffer>,
  ) {
    if (roomSeed.length < 16) throw new RangeError("seed");
    const seed = await crypto.subtle.importKey(
      "raw",
      roomSeed,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const round = new ArenaRound(quiz, revision, settings, seed);
    round.shared =
      settings.shuffle === "shared"
        ? await round.orders("")
        : round.questions.map((q) => q.options.map((_, i) => i));
    return round;
  }
  /** Private durable state only. Keep pending submissions separate for cheap per-answer writes. */
  checkpoint() {
    if (this.end) throw new Error("finished");
    return {
      phase: this.phase,
      settings: this.settings,
      joiningLocked: this.joiningLocked,
      index: this.index,
      startsAt: this.startsAt,
      deadline: this.deadline,
      startedAt: this.startedAt,
      answers: this.answers,
      skipped: this.skipped,
      adjustments: this.adjustments,
      commands: [...this.commands],
      leaders: this.leaders.map((p) => p.pid),
      players: [...this.players.values()].map((p) => ({ ...p, replies: [...p.replies] })),
    };
  }

  clock() {
    return { phase: this.phase, startsAt: this.startsAt, deadline: this.deadline };
  }

  submissions() {
    return [...this.pending];
  }

  /** Current question key for the live pending map, or null before the first question. */
  pendingKey(): string | null {
    return this.index >= 0 ? required(this.questions[this.index]).qKey : null;
  }

  pendingCount() {
    return this.pending.size;
  }

  pendingFor(pid: string): Readonly<PendingAnswer> | undefined {
    return this.pending.get(pid);
  }

  restore(
    state: ReturnType<ArenaRound["checkpoint"]>,
    pending: ReturnType<ArenaRound["submissions"]>,
  ) {
    const { players, leaders, commands, settings, ...fields } = state;
    Object.assign(this, fields);
    this.settings = settingsSchema.parse(settings);
    this.players = new Map(players.map((p) => [p.pid, { ...p, replies: new Map(p.replies) }]));
    this.leaders = leaders.map((pid) => required(this.players.get(pid)));
    this.commands = new Map(commands);
    this.pending = new Map(pending);
    return this;
  }

  private orders(pid: string) {
    return Promise.all(
      this.questions.map((q) => shuffleOrder(this.seed, q.qKey, pid, q.options.length)),
    );
  }
  private active() {
    return [...this.players.values()].filter((p) => !p.kicked);
  }
  private get current() {
    return required(this.questions[this.index]);
  }
  private get asking() {
    return this.phase === "read" || this.phase === "open";
  }
  private get eligibleFrom() {
    return this.index + (this.phase === "read" ? 0 : 1);
  }
  private joinStatus(pid: string): JoinAck | null {
    const existing = this.players.get(pid);
    if (this.end) return { reason: "ended" };
    if (existing) return existing.kicked ? { reason: "denied" } : { nick: existing.nick };
    if (this.joiningLocked) return { reason: "locked" };
    if (this.players.size >= PLAYER_CAP) return { reason: "full" };
    return null;
  }
  async join(pid: string, now: number): Promise<JoinAck> {
    if (!arenaIdSchema.safeParse(pid).success) return { reason: "denied" };
    this.tick(now);
    const refused = this.joinStatus(pid);
    if (refused) return refused;
    const order = this.settings.shuffle === "shared" ? this.shared : await this.orders(pid);
    // HMAC work can yield to a lock, kick, duplicate join or another admission.
    const changed = this.joinStatus(pid);
    if (changed) return changed;
    const genNick = generatedName(this.settings.language, this.players.size);
    const assigned = assignNickname(
      genNick,
      this.active().flatMap((p) => [p.nick, p.genNick]),
    );
    if ("reason" in assigned) return { reason: "denied" };
    const nick = assigned.nick;
    this.players.set(pid, {
      pid,
      nick,
      genNick: nick,
      order,
      firstQ: this.eligibleFrom,
      kicked: false,
      leftQ: null,
      points: 0,
      correct: 0,
      renames: 0,
      locked: false,
      replies: new Map(),
      rank: 1 + [...this.players.values()].filter((p) => p.points > 0).length,
      movement: 0,
    });
    return { nick };
  }
  private setName(player: Player, raw: string) {
    const taken = this.active()
      .filter((p) => p !== player)
      .flatMap((p) => [p.nick, p.genNick]);
    const result = assignNickname(raw, taken);
    if ("nick" in result) player.nick = result.nick;
    return result;
  }
  rename(pid: string, id: string, nick: string, now: number): RenameAck {
    this.tick(now);
    const p = this.players.get(pid);
    const reject = (reason: NameReason | "denied" | "locked" | "busy" | "limit"): RenameAck => ({
      t: "rename_rejected",
      id,
      reason,
    });
    if (
      !p ||
      p.kicked ||
      this.end ||
      !playerFrameSchema.safeParse({ t: "rename", id, nick }).success
    )
      return reject("denied");
    const previous = p.replies.get(id);
    if (previous) return { ...previous };
    let reply: RenameAck;
    if (this.settings.names === "locked" || p.locked) reply = reject("locked");
    else if (p.renames >= 3) reply = reject("limit");
    else if (this.asking) reply = reject("busy");
    else {
      const result = this.setName(p, nick);
      if ("reason" in result) reply = reject(result.reason);
      else {
        p.renames++;
        reply = { t: "renamed", id, nick: result.nick };
      }
    }
    p.replies.set(id, reply);
    return { ...reply };
  }
  answer(pid: string, q: string, r: unknown, now: number, rtt = 0): AnswerAck {
    const p = this.players.get(pid);
    if (!p || p.kicked || this.end) return { reason: "denied" };
    if (this.index < 0 || this.current.qKey !== q) return { reason: "stale" };
    this.tick(now);
    if (this.pending.has(pid) || Object.hasOwn(this.answers[q] ?? {}, pid)) return { stored: true };
    if (this.phase === "read") return { reason: "early" };
    if (this.phase !== "open") return { reason: "late" };
    if (p.firstQ > this.index) return { reason: "denied" };
    const order = required(p.order[this.index]);
    const current = this.current;
    let stored: number | number[];
    if (current.type === "choice") {
      if (typeof r !== "number" || !Number.isInteger(r) || r < 0 || r >= order.length)
        return { reason: "invalid" };
      stored = required(order[r]);
    } else {
      if (!Array.isArray(r) || r.length === 0 || r.length > order.length)
        return { reason: "invalid" };
      const seen = new Set<number>();
      const mapped: number[] = [];
      for (const item of r) {
        if (
          typeof item !== "number" ||
          !Number.isInteger(item) ||
          item < 0 ||
          item >= order.length ||
          seen.has(item)
        ) {
          return { reason: "invalid" };
        }
        seen.add(item);
        mapped.push(required(order[item]));
      }
      stored = mapped.toSorted((a, b) => a - b);
    }
    this.pending.set(pid, [stored, elapsedTime(now, this.startsAt, rtt)]);
    return { stored: true };
  }
  tick(now: number) {
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("clock");
    if (this.phase === "read" && now >= this.startsAt) this.phase = "open";
    if (this.phase === "open" && now > this.deadline + graceMs) this.reveal();
  }
  private open(now: number) {
    this.index++;
    this.pending.clear();
    this.startsAt = now + this.settings.readMs;
    this.deadline = this.startsAt + this.settings.timerDuration * 1000;
    this.phase = this.startsAt > now ? "read" : "open";
  }
  private rank() {
    const sorted = ranked([...this.players.values()], this.settings.language);
    this.leaders = sorted
      .map((row) => {
        const p = required(this.players.get(row.pid));
        p.movement = p.rank ? p.rank - row.rank : 0;
        p.rank = row.rank;
        return p;
      })
      .filter((p) => !p.kicked);
  }
  private reveal() {
    const q = this.current;
    const row: Record<string, StoredAnswer> = Object.create(null);
    for (const [pid, [stored, elapsed]] of this.pending) {
      const p = required(this.players.get(pid));
      const correct = grade(q, stored);
      const points = !correct
        ? 0
        : this.settings.preset === "assessment"
          ? q.base
          : this.settings.speed
            ? speedPoints(q.base, elapsed, this.deadline - this.startsAt)
            : q.base;
      row[pid] = [stored, elapsed, points, correct];
      p.points += points;
      if (correct) p.correct++;
    }
    this.answers[q.qKey] = row;
    this.phase = "reveal";
    this.rank();
  }
  command(raw: unknown, now: number): CommandResult {
    const parsed = hostCommandSchema.safeParse(raw);
    if (!parsed.success) return "invalid";
    const c = parsed.data;
    this.tick(now);
    const seen = this.commands.get(c.id);
    if (seen) return seen;
    const run = (): CommandResult => {
      if (this.end) return "phase";
      switch (c.t) {
        case "arena_start":
          if (this.phase !== "lobby" || !this.active().length) return "phase";
          this.startedAt = now;
          this.open(now);
          break;
        case "arena_reveal":
          if (this.phase !== "open") return "phase";
          this.reveal();
          break;
        case "arena_skip":
          if (!this.asking) return "phase";
          this.skipped.push(this.current.qKey);
          this.pending.clear();
          if (this.index + 1 === this.questions.length) this.finish("completed", now);
          else this.open(now);
          break;
        case "arena_next":
          if (this.phase !== "reveal" && this.phase !== "leaderboard") return "phase";
          if (this.phase === "reveal" && this.settings.showLeaderboard) this.phase = "leaderboard";
          else if (this.index + 1 === this.questions.length) this.finish("completed", now);
          else this.open(now);
          break;
        case "arena_end":
          this.finish("host", now);
          break;
        case "join_lock":
          this.joiningLocked = c.locked;
          break;
        case "names_lock":
          this.settings.names = c.locked ? "locked" : "allow";
          break;
        case "names_reset_all":
          for (const p of this.active()) p.nick = p.genNick;
          break;
        default: {
          const p = this.players.get(c.pid);
          if (!p || p.kicked) return "denied";
          if (c.t === "player_kick") {
            p.kicked = true;
            p.leftQ = Math.max(p.firstQ, this.eligibleFrom);
            this.rank();
          } else if (c.t === "player_reset_name") {
            p.nick = p.genNick;
            p.locked = true;
          } else if (c.t === "player_rename") {
            const result = this.setName(p, c.nick);
            if ("reason" in result) return result.reason;
          } else if (c.t === "adjust_player") {
            p.points += c.delta;
            this.adjustments.push({ pid: p.pid, delta: c.delta, at: now });
            this.rank();
          }
        }
      }
      return true;
    };
    const result = run();
    this.commands.set(c.id, result);
    return result;
  }
  expire(reason: "idle" | "hard" | "close", now: number) {
    this.tick(now);
    if (!this.end) this.finish(reason, now);
  }
  private finish(reason: Reason, now: number) {
    if (this.asking && !this.skipped.includes(this.current.qKey)) {
      if (this.phase === "read") this.skipped.push(this.current.qKey);
      else this.reveal();
    }
    this.rank();
    this.phase = "results";
    this.end = { reason, at: now };
  }
  snapshot(snapshotId: string, createdAt: number) {
    if (!this.end) throw new Error("live");
    this.final ??= buildSnapshot({
      snapshotId,
      createdAt,
      startedAt: this.startedAt,
      endedAt: this.end.at,
      endReason: this.end.reason,
      settings: this.settings,
      quiz: {
        title: this.title,
        quiz_rev: this.revision,
        questions: this.questions.slice(0, this.index + 1),
      },
      participants: [...this.players.values()].map(
        ({ pid, nick, genNick, firstQ, kicked, leftQ, points }) => ({
          pid,
          nick,
          genNick,
          firstQ,
          kicked,
          leftQ,
          points,
        }),
      ),
      answers: this.answers,
      skipped: this.skipped,
      adjustments: this.adjustments,
    });
    return structuredClone(this.final);
  }

  private presentCount() {
    return [...this.players.values()].filter(
      (p) => p.firstQ <= this.index && (p.leftQ === null || p.leftQ > this.index),
    ).length;
  }
  hostRoster() {
    return [...this.players.values()].map(
      ({ pid, nick, genNick, kicked, locked, renames, points }) => ({
        pid,
        nick,
        genNick,
        kicked,
        locked,
        renames,
        points,
      }),
    );
  }
  hostProgress(now: number) {
    this.tick(now);
    return {
      answered: this.pending.size,
      total: this.presentCount(),
      ids: [...this.pending.keys()],
    };
  }
  projector(now: number) {
    this.tick(now);
    return this.project();
  }
  reconnect(pid: string, now: number) {
    this.tick(now);
    const p = this.players.get(pid);
    return p && !p.kicked ? this.project(p) : null;
  }
  private project(p?: Player): ArenaView {
    const s = this.settings;
    const view: ArenaView = {
      phase: this.phase,
      preset: s.preset,
      total: this.asking || this.phase === "reveal" ? this.presentCount() : this.active().length,
      count: this.questions.length,
      joiningLocked: this.joiningLocked,
      namesLocked: s.names === "locked",
    };
    if (!p && !s.hideNames && this.phase === "lobby")
      view.lobby = this.active().map((player) => player.nick);
    if (s.showLeaderboard && (this.phase === "leaderboard" || this.end)) {
      view.leaders = this.leaders
        .slice(0, this.end && !p ? 10 : 5)
        .map(({ nick, rank, points, movement }) => ({
          rank,
          points,
          ...(!s.hideNames ? { nick, movement } : {}),
        }));
    }
    const revealed = this.phase === "reveal" || this.phase === "leaderboard";
    const order = (p?.order ?? this.shared)[this.index] ?? [];
    if (this.asking || this.phase === "reveal") {
      const q = this.current;
      view.question = {
        q: q.qKey,
        number: this.index + 1,
        text: q.text,
        type: q.type,
        startsAt: this.startsAt,
        deadline: this.deadline,
        answered: this.pending.size,
        letters: s.shuffle === "shared",
      };
      if (this.phase !== "read") view.question.options = order.map((i) => required(q.options[i]));
      if (revealed && s.showCorrect) {
        if (q.type === "choice") {
          view.question.correctIndex = order.indexOf(q.correctIndex);
        } else {
          view.question.correctIndexes = q.correctIndexes
            .map((index) => order.indexOf(index))
            .toSorted((a, b) => a - b);
        }
        const counts = q.options.map(() => 0);
        for (const [stored] of this.pending.values()) {
          for (const index of Array.isArray(stored) ? stored : [stored]) {
            counts[index] = (counts[index] ?? 0) + 1;
          }
        }
        view.question.distribution = order.map((i) => counts[i] ?? 0);
      }
    }
    if (p) {
      const pending = this.pending.get(p.pid);
      const me: NonNullable<ArenaView["me"]> = {
        nick: p.nick,
        locked: p.locked || view.namesLocked,
        eligible: p.firstQ <= this.index,
        stored: !!pending && !this.end,
      };
      if (pending && !this.end) {
        me.answer = Array.isArray(pending[0])
          ? pending[0].map((index) => order.indexOf(index)).toSorted((a, b) => a - b)
          : order.indexOf(pending[0]);
      }
      if (revealed && s.showCorrect && pending) {
        const answer = required(this.answers[this.current.qKey]?.[p.pid]);
        me.correct = answer[3];
        me.points = answer[2];
      }
      if (this.end || (s.showScore && (revealed || this.index > 0))) {
        me.score = p.points;
        me.rank = p.rank;
      }
      if (this.end) {
        const detail = this.questions
          .slice(p.firstQ, this.index + 1)
          .filter((item) => !this.skipped.includes(item.qKey));
        me.accuracy = detail.length ? p.correct / detail.length : null;
        if (s.showResults)
          me.detail = Object.fromEntries(
            detail.map((item) => [item.qKey, this.answers[item.qKey]?.[p.pid]?.[3] ?? null]),
          );
      }
      view.me = me;
    }
    return view;
  }
}
