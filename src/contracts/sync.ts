import { QUIZ_LIMITS } from "./quiz";
import type { SessionView } from "./session";

/** Host -> audience protocol. The host is authoritative; viewers only apply. */

export const SYNC_CHANNEL = "meowquiz-session";
export const SYNC_STORAGE_KEY = "meowquiz:session-snapshot";
export const SYNC_PROTOCOL_VERSION = 6;

export type SyncMessage =
  | { type: "hello"; version: number }
  /** Viewer liveness; the host uses it to switch into split/cockpit mode. */
  | { type: "viewer-ping"; version: number; hostId?: string }
  | { type: "viewer-bye"; version: number; hostId?: string }
  | {
      type: "snapshot";
      version: number;
      /** Host process id; a reload resets `seq`, so viewers compare this too. */
      epoch: string;
      sessionId: string;
      seq: number;
      view: SessionView;
    }
  | {
      type: "patch";
      version: number;
      epoch: string;
      sessionId: string;
      seq: number;
      view: SessionView;
    }
  | { type: "bye"; epoch: string; sessionId: string }
  /** Playback status from the player window: the only thing it may report about a video. */
  | {
      type: "viewer-video";
      version: number;
      hostId: string;
      slot: string;
      /** `blocked`: autoplay was refused. `failed`: it cannot be decoded or played there.
       * `dismiss`: big screen closed in that window. */
      event: "blocked" | "failed" | "dismiss";
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSafeSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStage(value: unknown): boolean {
  return (
    value === "idle" ||
    value === "board" ||
    value === "question" ||
    value === "verdict" ||
    value === "results"
  );
}

function isTeamList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= QUIZ_LIMITS.maxTeams &&
    value.every(
      (team) =>
        isRecord(team) &&
        typeof team.id === "string" &&
        team.id.length > 0 &&
        typeof team.name === "string" &&
        typeof team.score === "number" &&
        Number.isFinite(team.score) &&
        typeof team.colorIndex === "number" &&
        Number.isInteger(team.colorIndex) &&
        team.colorIndex >= 0 &&
        team.colorIndex < QUIZ_LIMITS.maxTeams &&
        team.archived === undefined,
    )
  );
}

function isAudienceQuiz(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value) || typeof value.title !== "string" || !Array.isArray(value.themes)) {
    return false;
  }
  return value.themes.every(
    (theme) =>
      isRecord(theme) &&
      typeof theme.name === "string" &&
      Array.isArray(theme.questions) &&
      theme.questions.every(
        (question) =>
          isRecord(question) &&
          (question.type === "text" || question.type === "choice" || question.type === "multi") &&
          typeof question.text === "string" &&
          Array.isArray(question.options),
      ),
  );
}

function isVideoCue(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.slot === "string" &&
    typeof value.playing === "boolean" &&
    typeof value.time === "number" &&
    Number.isFinite(value.time) &&
    value.time >= 0 &&
    isSafeSeq(value.cue) &&
    typeof value.big === "boolean" &&
    typeof value.volume === "number" &&
    value.volume >= 0 &&
    value.volume <= 1
  );
}

export function isSessionView(value: unknown): value is SessionView {
  if (!isRecord(value)) return false;
  if (typeof value.sessionId !== "string" || !isSafeSeq(value.seq)) return false;
  if (!isStage(value.stage) || !isAudienceQuiz(value.quiz)) return false;
  if (typeof value.quizId !== "string" || !isTeamList(value.teams)) return false;
  if (value.currentTeamId !== null && typeof value.currentTeamId !== "string") return false;
  const teams = value.teams as { id: string }[];
  if (value.currentTeamId !== null && !teams.some((team) => team.id === value.currentTeamId)) {
    return false;
  }
  if (teams.length > 0 && value.currentTeamId === null) return false;
  if (!Array.isArray(value.answered) || !value.answered.every((k) => typeof k === "string")) {
    return false;
  }
  if (value.open !== null) {
    if (!isRecord(value.open)) return false;
    if (!Number.isSafeInteger(value.open.themeIndex)) return false;
    if (!Number.isSafeInteger(value.open.questionIndex)) return false;
  }
  if (value.pickedOption !== null && !Number.isSafeInteger(value.pickedOption)) return false;
  if (
    value.pickedOptions !== undefined &&
    (!Array.isArray(value.pickedOptions) ||
      !value.pickedOptions.every((item) => Number.isSafeInteger(item) && item >= 0))
  ) {
    return false;
  }
  if (typeof value.value !== "number" || typeof value.totalQuestions !== "number") return false;
  if (value.themeMode !== "dark" && value.themeMode !== "light") return false;
  if (typeof value.backgroundImage !== "string") return false;
  if (typeof value.backgroundDim !== "number") return false;
  if (typeof value.backgroundColor !== "string") return false;
  if (typeof value.accentColor !== "string") return false;
  if (typeof value.focusColor !== "string") return false;
  if (typeof value.panelOpacity !== "number" || !Number.isFinite(value.panelOpacity)) return false;
  if (value.panelOpacity < 0.55 || value.panelOpacity > 1) return false;
  if (typeof value.presenterScale !== "number" || !Number.isFinite(value.presenterScale)) {
    return false;
  }
  if (value.presenterScale < 0.8 || value.presenterScale > 2) return false;
  if (
    typeof value.timerDuration !== "number" ||
    !Number.isFinite(value.timerDuration) ||
    value.timerDuration < 0 ||
    value.timerDuration > 300
  ) {
    return false;
  }
  if (value.hasVideo !== undefined && typeof value.hasVideo !== "boolean") return false;
  if (value.video !== undefined && value.video !== null && !isVideoCue(value.video)) return false;
  if (value.timerEndsAt !== null && !Number.isFinite(value.timerEndsAt)) return false;
  // Absent from an older host build: treat as not waiting.
  if (typeof value.timerStartsAt === "number" && !Number.isFinite(value.timerStartsAt))
    return false;
  if (
    typeof value.timerRemaining !== "number" ||
    !Number.isFinite(value.timerRemaining) ||
    value.timerRemaining < 0 ||
    value.timerRemaining > value.timerDuration * 1000 + 1000
  ) {
    return false;
  }
  if (typeof value.timerRunning !== "boolean") return false;
  if (typeof value.reducedMotion !== "boolean") return false;
  // Absent from an older host build: the projector keeps its own language.
  if (value.language !== undefined && value.language !== "ru" && value.language !== "en") {
    return false;
  }
  if (value.verdict !== null) {
    if (!isRecord(value.verdict)) return false;
    if (typeof value.verdict.correct !== "boolean") return false;
    if (typeof value.verdict.awarded !== "number" || !Number.isFinite(value.verdict.awarded)) {
      return false;
    }
    if (typeof value.verdict.teamName !== "string") return false;
    const { returnAt, returnMs } = value.verdict;
    if (returnAt !== null && (typeof returnAt !== "number" || !Number.isFinite(returnAt))) {
      return false;
    }
    if (typeof returnMs !== "number" || !Number.isFinite(returnMs) || returnMs < 0) return false;
    if (value.stage !== "verdict") return false;
  } else if (value.stage === "verdict") {
    return false;
  }
  if (value.reveal === true) {
    if (
      value.correctOptions !== undefined &&
      (!Array.isArray(value.correctOptions) ||
        !value.correctOptions.every((item) => Number.isSafeInteger(item) && item >= 0))
    ) {
      return false;
    }
    return (
      typeof value.answerText === "string" &&
      (value.correctOption === null || Number.isSafeInteger(value.correctOption))
    );
  }
  return value.reveal === false && value.correctOptions === undefined;
}

export function isSyncMessage(value: unknown): value is SyncMessage {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "hello":
      return typeof value.version === "number";
    case "viewer-ping":
    case "viewer-bye":
      return (
        value.version === SYNC_PROTOCOL_VERSION &&
        (value.hostId === undefined || typeof value.hostId === "string")
      );
    case "viewer-video":
      return (
        value.version === SYNC_PROTOCOL_VERSION &&
        typeof value.hostId === "string" &&
        typeof value.slot === "string" &&
        (value.event === "blocked" || value.event === "failed" || value.event === "dismiss")
      );
    case "snapshot":
    case "patch":
      return (
        value.version === SYNC_PROTOCOL_VERSION &&
        typeof value.epoch === "string" &&
        value.epoch.length > 0 &&
        typeof value.sessionId === "string" &&
        isSafeSeq(value.seq) &&
        isSessionView(value.view)
      );
    case "bye":
      return typeof value.epoch === "string" && typeof value.sessionId === "string";
    default:
      return false;
  }
}

/**
 * Orders messages inside one host/session. Snapshots are accepted at equal or
 * newer sequence numbers (re-applying one is idempotent); patches must be
 * strictly newer so a late delivery can never regress the viewer. Host
 * identity and takeover are handled by `sync/latch.ts`.
 */
export function shouldApply(lastSeq: number, message: SyncMessage): boolean {
  if (message.type !== "snapshot" && message.type !== "patch") return false;
  return message.type === "snapshot" ? message.seq >= lastSeq : message.seq > lastSeq;
}
