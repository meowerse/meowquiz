import { z } from "zod";

export const PLAYER_CAP = 50;
export const arenaIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((s) => !Object.hasOwn(Object.prototype, s));
const id = arenaIdSchema;
const key = z.string().regex(/^q[0-9]{3}$/);
const time = z.int().nonnegative();
const index = z.int().min(0).max(5);
const answerSet = z
  .array(index)
  .min(1)
  .max(6)
  .refine((items) => new Set(items).size === items.length);
const answerValue = z.union([index, answerSet]);
const nick = z.string().max(256);
export const playerFrameSchema = z.discriminatedUnion("t", [
  z.strictObject({ t: z.literal("join"), code: z.string().min(1).max(32) }),
  z.strictObject({ t: z.literal("resume"), token: z.string().min(1).max(256) }),
  z.strictObject({ t: z.literal("answer"), id, q: key, r: answerValue }),
  z.strictObject({ t: z.literal("rename"), id, nick }),
]);
export type PlayerFrame = z.infer<typeof playerFrameSchema>;
export type NameReason = "charset" | "length" | "mixed_script" | "reserved" | "blocked";
export type RenameAck =
  | { t: "renamed"; id: string; nick: string }
  | {
      t: "rename_rejected";
      id: string;
      reason: NameReason | "locked" | "limit" | "busy" | "denied";
    };
export type AnswerAck =
  | { stored: true }
  | { reason: "early" | "late" | "invalid" | "denied" | "stale" };
export type JoinAck = { nick: string } | { reason: "locked" | "full" | "denied" | "ended" };
export type ParticipantReply =
  | RenameAck
  | AnswerAck
  | { t: "joined"; token: string; nick: string }
  | { t: "join_rejected"; reason: Extract<JoinAck, { reason: string }>["reason"] };
export const hostCommandSchema = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.enum([
      "arena_start",
      "arena_next",
      "arena_reveal",
      "arena_skip",
      "arena_end",
      "names_reset_all",
    ]),
    id,
  }),
  z.strictObject({ t: z.enum(["names_lock", "join_lock"]), id, locked: z.boolean() }),
  z.strictObject({ t: z.enum(["player_reset_name", "player_kick"]), id, pid: id }),
  z.strictObject({ t: z.literal("player_rename"), id, pid: id, nick }),
  z.strictObject({
    t: z.literal("adjust_player"),
    id,
    pid: id,
    delta: z.int().min(-1000000).max(1000000),
  }),
]);
export type HostCommand = z.infer<typeof hostCommandSchema>;
export const arenaPresetSchema = z.enum(["competition", "assessment"]);
export type ArenaPreset = z.infer<typeof arenaPresetSchema>;
export const DEFAULT_ARENA_PRESET: ArenaPreset = "competition";
export const settingsSchema = z
  .strictObject({
    preset: arenaPresetSchema.default(DEFAULT_ARENA_PRESET),
    speed: z.boolean(),
    shuffle: z.enum(["shared", "individual"]),
    names: z.enum(["allow", "locked"]),
    language: z.enum(["ru", "en"]),
    hideNames: z.boolean(),
    showCorrect: z.boolean(),
    showScore: z.boolean(),
    showLeaderboard: z.boolean(),
    showResults: z.boolean(),
    timerDuration: z.int().min(1).max(300),
    readMs: time.max(300000),
  })
  .refine((s) => s.preset !== "assessment" || !s.speed);
export type ArenaSettings = z.infer<typeof settingsSchema>;
export type ArenaPhase = "lobby" | "read" | "open" | "reveal" | "leaderboard" | "results";
export interface Standing {
  nick?: string;
  rank: number;
  points: number;
  movement?: number;
}
export interface ArenaView {
  phase: ArenaPhase;
  preset?: ArenaPreset;
  total: number;
  count: number;
  joiningLocked: boolean;
  namesLocked: boolean;
  lobby?: string[];
  leaders?: Standing[];
  question?: {
    q: string;
    number: number;
    text: string;
    startsAt: number;
    deadline: number;
    answered: number;
    letters: boolean;
    type: "choice" | "multi";
    options?: string[];
    correctIndex?: number;
    correctIndexes?: number[];
    distribution?: number[];
  };
  me?: {
    nick: string;
    locked: boolean;
    eligible: boolean;
    stored: boolean;
    answer?: number | number[];
    correct?: boolean;
    points?: number;
    score?: number;
    rank?: number;
    accuracy?: number | null;
    detail?: Record<string, boolean | null>;
  };
}
const choiceQuestion = z
  .strictObject({
    qKey: key,
    type: z.literal("choice"),
    text: z.string(),
    options: z.array(z.string()).min(2).max(6),
    correctIndex: index,
    base: z.int().positive(),
  })
  .refine((q) => q.correctIndex < q.options.length);
const multiQuestion = z
  .strictObject({
    qKey: key,
    type: z.literal("multi"),
    text: z.string(),
    options: z.array(z.string()).min(2).max(6),
    correctIndexes: z.array(index).min(1).max(6),
    base: z.int().positive(),
  })
  .refine(
    (q) =>
      new Set(q.correctIndexes).size === q.correctIndexes.length &&
      q.correctIndexes.every((item) => item < q.options.length),
  );
const question = z.union([choiceQuestion, multiQuestion]);
const handle = z.string().min(2).max(20);
const participant = z.strictObject({
  pid: id,
  nick: handle,
  genNick: handle,
  firstQ: time.max(100),
  kicked: z.boolean(),
  leftQ: time.max(100).nullable(),
  points: z.int(),
});
const answer = z.tuple([answerValue, time, z.int().nonnegative(), z.boolean()]);
function sameSet(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  return (
    seen.size === left.length &&
    new Set(right).size === right.length &&
    right.every((item) => seen.has(item))
  );
}
export const resultsSchema = z
  .strictObject({
    format: z.literal("meowquiz-results"),
    version: z.literal(1),
    snapshotId: z.string().regex(/^[a-f0-9]{32}$/),
    createdAt: time,
    startedAt: time.nullable(),
    endedAt: time,
    endReason: z.enum(["completed", "host", "idle", "hard", "close"]),
    settings: settingsSchema,
    quiz: z.strictObject({
      title: z.string(),
      quiz_rev: z.string().min(1).max(128),
      questions: z.array(question).max(100),
    }),
    participants: z.array(participant).max(PLAYER_CAP),
    answers: z.record(key, z.record(id, answer)),
    skipped: z.array(key).max(100),
    adjustments: z.array(z.strictObject({ pid: id, delta: z.int(), at: time })),
  })
  .refine((s) => {
    const players = new Map(s.participants.map((p) => [p.pid, p]));
    const questions = new Map(s.quiz.questions.map((q, i) => [q.qKey, { q, i }]));
    return (
      (s.startedAt === null || s.startedAt <= s.endedAt) &&
      s.endedAt <= s.createdAt &&
      new Set(s.skipped).size === s.skipped.length &&
      s.participants.every(
        (p) =>
          p.firstQ <= questions.size &&
          (p.kicked
            ? p.leftQ !== null && p.leftQ >= p.firstQ && p.leftQ <= questions.size
            : p.leftQ === null),
      ) &&
      players.size === s.participants.length &&
      questions.size === s.quiz.questions.length &&
      s.skipped.every((k) => questions.has(k)) &&
      s.adjustments.every((a) => players.has(a.pid)) &&
      Object.entries(s.answers).every(([k, row]) => {
        const item = questions.get(k);
        return (
          item &&
          !s.skipped.includes(k) &&
          Object.entries(row).every(([pid, [r, , , correct]]) => {
            const p = players.get(pid);
            return (
              p &&
              p.firstQ <= item.i &&
              (p.leftQ === null || item.i < p.leftQ) &&
              (item.q.type === "choice"
                ? typeof r === "number" &&
                  r < item.q.options.length &&
                  correct === (r === item.q.correctIndex)
                : Array.isArray(r) &&
                  r.length > 0 &&
                  new Set(r).size === r.length &&
                  r.every((value) => value < item.q.options.length) &&
                  correct === sameSet(r, item.q.correctIndexes))
            );
          })
        );
      })
    );
  });
export type ResultsSnapshot = z.infer<typeof resultsSchema>;
export type StoredAnswer = ResultsSnapshot["answers"][string][string];
export type ResultsFrame =
  | { t: "results_ready"; snapshotId: string; sha256: string; bytes: number; chunks: number }
  | { t: "results_chunk"; snapshotId: string; i: number; data: string }
  | { t: "results_ack"; snapshotId: string; sha256: string }
  | { t: "results_acked"; snapshotId: string; claimedAt: number }
  | { t: "results_error"; code: "RESULTS_MISMATCH" }
  | { t: "results_gone" }
  | { t: "results_discard"; snapshotId: string };
