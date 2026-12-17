import { z } from "zod";
import type { GameCommand } from "../src/core/commands";
import { QUIZ_LIMITS } from "../src/contracts/quiz";
import type { SessionView } from "../src/contracts/session";

/** `meowquiz.room.v1`: the WebSocket subprotocol IS the version (mismatch -> 426). */
export const SUBPROTOCOL = "meowquiz.room.v1";
export const TOKEN_PREFIX = "tok.";

export const LIMITS = {
  viewers: 20,
  privileged: 4,
  liveCodes: 10,
  frameBytes: 4096,
  uploadBytes: 256 * 1024,
  stateBytes: 16 * 1024,
  snapshotBytes: 300 * 1024,
  attachmentBytes: 512,
  leaseMs: 45_000,
  viewerCodeTtlMs: 15 * 60_000,
  privilegedCodeTtlMs: 5 * 60_000,
  pairingTtlMs: 5 * 60_000,
  idleMs: 12 * 3_600_000,
  hardMs: 24 * 3_600_000,
  closeDeleteMs: 10 * 60_000,
  /** After an owner recovery, `operators/self` is refused for this long so a thief cannot re-mint. */
  selfOperatorCooldownMs: 15 * 60_000,
  /** Command-log entries younger than this are never pruned (M6). */
  replayMs: 3_600_000,
  /** Media GETs per room lifetime (DO SQL counter) and per device per minute (DO memory). */
  mediaPerRoom: 5000,
  /** Owner, operators and co-hosts: their own pool, so an audience cannot drain it. */
  mediaPerRoomPrivileged: 2000,
  mediaPerDevicePerMin: 120,
} as const;

export const ERROR_CODES = [
  "BAD_MESSAGE",
  "FORBIDDEN",
  "STALE_EPOCH",
  "REVISION_CONFLICT",
  "INVALID_TRANSITION",
  "ID_REUSED",
  "ROOM_CLOSED",
  "ROOM_FULL",
  "RATE_LIMITED",
  "CODE_INVALID",
  "QUIZ_INVALID",
  "MEDIA_MISSING",
  "TOO_LARGE",
  "ROOM_TOO_OLD",
  "CONFLICT",
  "ROOM_LIMIT",
  "INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const CLOSE = {
  revoked: 4001,
  closed: 4002,
  roleChanged: 4003,
  /** Privileged device without a live session of its own account: "Sign in again". */
  sessionRequired: 4401,
  policy: 1008,
  /** The library could not be asked: retry later (clients reconnect with backoff, never sign out). */
  unavailable: 1013,
  outbound: 1011,
} as const;

const int = z.number().int();
const hex = z.string().regex(/^(#[0-9a-fA-F]{6})?$/);

export const appearanceSchema = z.strictObject({
  themeMode: z.enum(["dark", "light"]),
  backgroundDim: z.number().min(0).max(1),
  backgroundColor: hex,
  accentColor: hex,
  focusColor: hex,
  panelOpacity: z.number().min(0.55).max(1),
  presenterScale: z.number().min(0.8).max(2),
  reducedMotion: z.boolean(),
});

export const gameCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("select_question"),
    theme: int.min(0),
    question: int.min(0),
    autostart: z
      .strictObject({
        seconds: int.min(1).max(300),
        delay: z.union([z.literal(3), z.literal(5), z.literal(10)]),
      })
      .optional(),
  }),
  z.strictObject({ type: z.literal("reveal_answer") }),
  z.strictObject({
    type: z.literal("pick_option"),
    option: z.union([
      int.min(0),
      z
        .array(int.min(0))
        .min(1)
        .max(6)
        .refine((items) => new Set(items).size === items.length),
    ]),
  }),
  z.strictObject({ type: z.literal("toggle_option"), option: int.min(0) }),
  z.strictObject({
    type: z.literal("award_points"),
    correct: z.boolean(),
    autoReturn: z.union([z.literal(3), z.literal(5), z.literal(8), z.literal(10)]).optional(),
  }),
  z.strictObject({ type: z.literal("continue") }),
  z.strictObject({ type: z.literal("hold_verdict") }),
  z.strictObject({ type: z.literal("cancel_question") }),
  z.strictObject({ type: z.literal("undo") }),
  z.strictObject({ type: z.literal("start_timer"), seconds: int.min(1).max(300) }),
  z.strictObject({ type: z.literal("pause_timer") }),
  z.strictObject({ type: z.literal("resume_timer") }),
  z.strictObject({ type: z.literal("reset_timer") }),
  z.strictObject({
    type: z.literal("adjust_score"),
    teamId: z.string().min(1).max(64),
    delta: int.min(-10000).max(10000),
  }),
  z.strictObject({ type: z.literal("set_turn"), teamId: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal("add_team"), name: z.string().max(80).optional() }),
  z.strictObject({
    type: z.literal("rename_team"),
    teamId: z.string().min(1).max(64),
    name: z.string().max(80),
  }),
  z.strictObject({
    type: z.literal("set_team_color"),
    teamId: z.string().min(1).max(64),
    colorIndex: int.min(0).max(QUIZ_LIMITS.maxTeams - 1),
  }),
  z.strictObject({
    type: z.literal("move_team"),
    teamId: z.string().min(1).max(64),
    direction: z.enum(["up", "down"]),
  }),
  z.strictObject({ type: z.literal("remove_team"), teamId: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal("archive_team"), teamId: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal("restore_team"), teamId: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal("finish_early") }),
  z.strictObject({ type: z.literal("restart") }),
  z.strictObject({ type: z.literal("set_appearance"), appearance: appearanceSchema }),
]);

const id = z.uuid();
const rev = int.min(0);

export const adminSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("label"), deviceId: id, label: z.string().min(1).max(40) }),
  z.strictObject({ type: z.literal("revoke"), deviceId: id }),
  z.strictObject({ type: z.literal("mint"), kind: z.enum(["viewer", "privileged"]) }),
  z.strictObject({ type: z.literal("revoke_viewers") }),
  z.strictObject({ type: z.literal("close") }),
]);

/** Client -> server frames. */
export const clientFrameSchema = z.discriminatedUnion("t", [
  z.strictObject({ t: z.literal("resume"), rev, quizRev: z.string().max(64).optional() }),
  z.strictObject({ t: z.literal("ping"), clientNow: z.number() }),
  z.strictObject({ t: z.literal("cmd"), id, rev, epoch: int.min(0), c: gameCommandSchema }),
  z.strictObject({ t: z.literal("takeover"), id, expectEpoch: int.min(0) }),
  z.strictObject({ t: z.literal("release"), id, epoch: int.min(0) }),
  z.strictObject({ t: z.literal("admin"), id, a: adminSchema }),
]);
export type ClientFrame = z.infer<typeof clientFrameSchema>;
export type AdminAction = z.infer<typeof adminSchema>;

// ---------------------------------------------------------------------------------------------
// Public (viewer-safe) shapes. Every object is strict: an `answer`/`notes`/`correctIndex`/`priv`
// key anywhere makes the frame fail validation, which is the runtime fail-closed gate.

const team = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string(),
  score: z.number().finite(),
  colorIndex: int.min(0).max(QUIZ_LIMITS.maxTeams - 1),
});
const stateTeam = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string(),
  score: z.number().finite(),
  colorIndex: int.min(0).max(QUIZ_LIMITS.maxTeams - 1),
  archived: z.boolean().optional(),
});
const answerRecord = z.strictObject({
  themeIndex: int.min(0),
  questionIndex: int.min(0),
  teamId: z.string().min(1).max(64),
  awarded: z.number().finite().min(0),
});
const verdict = z.strictObject({
  correct: z.boolean(),
  awarded: z.number().finite(),
  teamName: z.string(),
  returnAt: z.number().finite().nullable(),
  returnMs: z.number().finite().min(0),
});

export const audienceQuizSchema = z.strictObject({
  title: z.string(),
  themes: z.array(
    z.strictObject({
      name: z.string(),
      questions: z.array(
        z.strictObject({
          type: z.enum(["text", "choice", "multi"]),
          text: z.string(),
          options: z.array(z.string()),
        }),
      ),
    }),
  ),
});

const publicBase = {
  sessionId: z.string(),
  stage: z.enum(["idle", "board", "question", "verdict", "results"]),
  quizId: z.string(),
  teams: z.array(team),
  currentTeamId: z.string().nullable(),
  answered: z.array(z.string()),
  open: z.strictObject({ themeIndex: int, questionIndex: int }).nullable(),
  pickedOption: int.nullable(),
  pickedOptions: z.array(int.min(0)).max(6).optional(),
  value: z.number(),
  totalQuestions: int,
  themeMode: z.enum(["dark", "light"]),
  backgroundImage: z.literal(""),
  backgroundDim: z.number(),
  backgroundColor: z.string(),
  accentColor: z.string(),
  focusColor: z.string(),
  panelOpacity: z.number().min(0.55).max(1),
  presenterScale: z.number().min(0.8).max(2),
  reducedMotion: z.boolean(),
  timerDuration: z.number().min(0).max(300),
  timerEndsAt: z.number().nullable(),
  timerStartsAt: z.number().nullable(),
  timerRemaining: z.number().min(0),
  timerRunning: z.boolean(),
  verdict: verdict.nullable(),
};

export const publicViewSchema = z.union([
  z.strictObject({ ...publicBase, reveal: z.literal(false) }),
  z.strictObject({
    ...publicBase,
    reveal: z.literal(true),
    answerText: z.string(),
    correctOption: int.nullable(),
    correctOptions: z.array(int.min(0)).max(6).optional(),
  }),
]);

/**
 * `SessionView` without `quiz`/`seq` (local wallpapers are not shareable in v1, so
 * `backgroundImage` is always ""). Kept as a union: a plain `Omit` would collapse it.
 */
export type PublicView = SessionView extends infer V
  ? V extends unknown
    ? Omit<V, "quiz" | "seq" | "backgroundImage" | "language"> & { backgroundImage: "" }
    : never
  : never;

// ---------------------------------------------------------------------------------------------
// Privileged payloads.

const textWire = {
  type: z.literal("text"),
  text: z.string(),
  answer: z.string(),
  notes: z.string().optional(),
};
const choiceWire = {
  type: z.literal("choice"),
  text: z.string(),
  options: z.array(z.string()),
  correct: int,
  notes: z.string().optional(),
};
const multiWire = {
  type: z.literal("multi"),
  text: z.string(),
  options: z.array(z.string()),
  correct: z.array(int),
  notes: z.string().optional(),
};

/** Schema 2 is frozen and strict; schema 3 carries unknown keys verbatim. */
function quizWireSchemaFor(schema: 2 | 3) {
  const make = schema === 2 ? z.strictObject : z.looseObject;
  const question = z.union([make(textWire), make(choiceWire), make(multiWire)]);
  return make({
    schema: z.literal(schema),
    title: z.string(),
    version: z.string(),
    requires: z.array(z.string()).optional(),
    themes: z.array(make({ name: z.string(), questions: z.array(question) })),
  });
}

export const quizWireSchema = z.union([quizWireSchemaFor(2), quizWireSchemaFor(3)]);

export const sessionStateSchema = z.strictObject({
  schema: z.literal(1),
  sessionId: z.string(),
  quizId: z.string(),
  teams: z.array(stateTeam),
  answered: z.array(z.string()),
  currentTeamId: z.string(),
  open: z.strictObject({ themeIndex: int, questionIndex: int }).nullable(),
  reveal: z.boolean(),
  pickedOption: int.nullable(),
  pickedOptions: z.array(int.min(0)).max(6).optional(),
  timerDuration: z.number().optional(),
  timerDeadline: z.number().nullable().optional(),
  timerRemainingMs: z.number().optional(),
  timerStartsAt: z.number().nullable().optional(),
  lastUndo: z
    .strictObject({
      themeIndex: int,
      questionIndex: int,
      teamId: z.string().min(1).max(64),
      awarded: z.number(),
    })
    .optional(),
  answerHistory: z.array(answerRecord).optional(),
  updatedAt: z.number(),
});

const role = z.enum(["owner", "operator", "co_host", "viewer"]);
export type Role = z.infer<typeof role>;

export const privSchema = z.strictObject({
  session: sessionStateSchema,
  verdict: verdict.nullable(),
  canUndo: z.boolean(),
  roomExpiresAt: z.number(),
  devices: z.array(
    z.strictObject({ deviceId: z.string(), label: z.string(), role, connected: z.boolean() }),
  ),
  codes: z.array(
    z.strictObject({
      code: z.string(),
      kind: z.enum(["viewer", "privileged"]),
      expiresAt: z.number(),
      uses: int,
      maxUses: int,
    }),
  ),
});
export type Priv = z.infer<typeof privSchema>;

// ---------------------------------------------------------------------------------------------
// Server -> client frames.

/**
 * Capabilities a server announces in every snapshot. A client only uses a command that needs one
 * when it is listed, so an old server (strict schemas) is never sent a key it would refuse.
 * Team management is not negotiated: it changed the SessionView/session/seed shapes incompatibly,
 * so the room Worker and web client deploy in lockstep.
 */
export const FEATURES = ["verdict_return"] as const;

const common = {
  features: z.array(z.string()),
  rev,
  epoch: int,
  serverNow: z.number(),
  self: z.strictObject({ deviceId: z.string(), role }),
  operator: z.strictObject({ deviceId: z.string().nullable() }),
  quizRev: z.string(),
};
const ack = z.strictObject({ t: z.literal("ack"), id: z.string(), rev, replay: z.boolean() });
const nack = z.strictObject({
  t: z.literal("nack"),
  id: z.string(),
  code: z.enum(ERROR_CODES),
  rev,
  epoch: int,
});
const pong = z.strictObject({ t: z.literal("pong"), clientNow: z.number(), serverNow: z.number() });
const closed = z.strictObject({ t: z.literal("closed"), reason: z.string() });
const operatorFrame = z.strictObject({
  t: z.literal("operator"),
  epoch: int,
  deviceId: z.string().nullable(),
});

export const viewerFrameSchema = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.literal("snapshot"),
    ...common,
    quiz: audienceQuizSchema.optional(),
    view: publicViewSchema,
  }),
  z.strictObject({ t: z.literal("state"), rev, serverNow: z.number(), view: publicViewSchema }),
  pong,
  closed,
]);

export const privFrameSchema = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.literal("snapshot"),
    ...common,
    quiz: quizWireSchema.optional(),
    view: publicViewSchema,
    priv: privSchema,
  }),
  z.strictObject({
    t: z.literal("state"),
    rev,
    serverNow: z.number(),
    view: publicViewSchema,
    priv: privSchema,
  }),
  operatorFrame,
  ack,
  nack,
  pong,
  closed,
]);

export type ViewerFrame = z.infer<typeof viewerFrameSchema>;
export type PrivFrame = z.infer<typeof privFrameSchema>;

// ---------------------------------------------------------------------------------------------
// HTTP bodies (Worker boundary).

/**
 * "Go online" with a game already in progress. Only what the host can already do from the board
 * is accepted; the room rebuilds and re-validates the session (`GameSession.fromState`), so a bad
 * seed degrades to "ignored" fields or a BAD_MESSAGE, never to a state the engine cannot reach.
 * Timers and undo history are deliberately not seeded (they live on a different clock).
 */
export const seedSchema = z.strictObject({
  scores: z
    .array(z.number().finite().min(-1_000_000_000).max(1_000_000_000))
    .max(QUIZ_LIMITS.maxTeams),
  answered: z.array(z.string().max(16)).max(500),
  /** Legacy positional turn; new clients send `currentTeamId` alongside stable team ids. */
  currentTeamIndex: int
    .min(0)
    .max(QUIZ_LIMITS.maxTeams - 1)
    .optional(),
  currentTeamId: z.string().min(1).max(64).optional(),
  teamIds: z.array(z.string().min(1).max(64)).max(QUIZ_LIMITS.maxTeams).optional(),
  colorIndexes: z
    .array(int.min(0).max(QUIZ_LIMITS.maxTeams - 1))
    .max(QUIZ_LIMITS.maxTeams)
    .optional(),
  archived: z.array(z.boolean()).max(QUIZ_LIMITS.maxTeams).optional(),
  answerHistory: z.array(answerRecord).max(500).optional(),
  open: z.strictObject({ themeIndex: int.min(0), questionIndex: int.min(0) }).nullable(),
  reveal: z.boolean(),
  pickedOption: int.min(0).nullable(),
  pickedOptions: z.array(int.min(0)).max(6).optional(),
});

export const createKeySchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
export const createRoomSchema = z.strictObject({
  quiz: z.unknown(),
  teams: z.array(z.string().max(40)).max(QUIZ_LIMITS.maxTeams).default([]),
  appearance: appearanceSchema.optional(),
  seed: seedSchema.optional(),
  /** Idempotency key of the create contract (client random, 22 base64url chars). */
  createKey: createKeySchema.optional(),
});
/** Owner recovery disconnects the owner's other devices: it must be asked for explicitly. */
export const recoverBodySchema = z.strictObject({ confirmDisconnectOthers: z.literal(true) });
export const codeBodySchema = z.strictObject({ code: z.string().regex(/^[2-9A-HJ-NP-Z]{8}$/) });
/** The display generates its own device token and sends only the SHA-256 hex of it. */
export const pairingBodySchema = z.strictObject({ tokenHash: z.string().regex(/^[0-9a-f]{64}$/) });
export const claimBodySchema = z.strictObject({
  code: z.string().regex(/^[2-9A-HJ-NP-Z]{6}$/),
  roomId: z.string().min(1).max(128),
});

export type { GameCommand };

export { rebaseDeadline } from "../src/sync/connected/clock";
