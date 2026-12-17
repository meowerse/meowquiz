import type { VerdictInfo } from "../contracts/session";
import type { GameSession } from "./session";
import { holdVerdict, isArmingDelay, newVerdict, verdictDue } from "./verdict-timer";

/**
 * Pure command layer shared by the connected room. Mirrors the `operator.tsx`
 * handlers exactly (verdict handling lives here, never in `GameSession`, so the
 * offline stage machine is unchanged). No DOM, no storage, no zod.
 */

export interface Appearance {
  themeMode: "dark" | "light";
  backgroundDim: number;
  backgroundColor: string;
  accentColor: string;
  focusColor: string;
  /** 0.55 to 1, the `isSessionView` bound. */
  panelOpacity: number;
  /** 0.8 to 2, the `isSessionView` bound. */
  presenterScale: number;
  reducedMotion: boolean;
}

export const DEFAULT_APPEARANCE: Appearance = {
  themeMode: "dark",
  backgroundDim: 0.6,
  backgroundColor: "",
  accentColor: "",
  focusColor: "",
  panelOpacity: 0.96,
  presenterScale: 1,
  reducedMotion: false,
};

export const SCORE_DELTA_MAX = 10000;
/** Total score stays far from float precision limits however often it is adjusted. */
export const SCORE_ABS_MAX = 1_000_000_000;

/** Mirrors the operator: autostart is armed only for a configured timer and read-delay. */
export interface Autostart {
  seconds: number;
  delay: 3 | 5 | 10;
}

export type GameCommand =
  | {
      type: "select_question";
      theme: number;
      question: number;
      autostart?: Autostart | undefined;
    }
  | { type: "reveal_answer" }
  | { type: "pick_option"; option: number | number[] }
  | { type: "toggle_option"; option: number }
  | { type: "award_points"; correct: boolean; autoReturn?: 3 | 5 | 8 | 10 | undefined }
  | { type: "continue" }
  /** Cancels the verdict auto-return; the verdict stays until `continue`. */
  | { type: "hold_verdict" }
  | { type: "cancel_question" }
  | { type: "undo" }
  | { type: "start_timer"; seconds: number }
  | { type: "pause_timer" }
  | { type: "resume_timer" }
  | { type: "reset_timer" }
  | { type: "adjust_score"; teamId: string; delta: number }
  | { type: "set_turn"; teamId: string }
  | { type: "add_team"; name?: string | undefined }
  | { type: "rename_team"; teamId: string; name: string }
  | { type: "set_team_color"; teamId: string; colorIndex: number }
  | { type: "move_team"; teamId: string; direction: "up" | "down" }
  | { type: "remove_team"; teamId: string }
  | { type: "archive_team"; teamId: string }
  | { type: "restore_team"; teamId: string }
  | { type: "finish_early" }
  | { type: "restart" }
  | { type: "set_appearance"; appearance: Appearance };

export interface RoomGame {
  session: GameSession;
  verdict: VerdictInfo | null;
  appearance: Appearance;
}

function validAutostart(a: Autostart): boolean {
  return (
    Number.isInteger(a.seconds) &&
    a.seconds >= 1 &&
    a.seconds <= 300 &&
    (a.delay === 3 || a.delay === 5 || a.delay === 10)
  );
}

const HEX_OR_EMPTY = /^(#[0-9a-f]{6})?$/i;

export function isAppearance(value: Appearance): boolean {
  return (
    HEX_OR_EMPTY.test(value.backgroundColor) &&
    HEX_OR_EMPTY.test(value.accentColor) &&
    HEX_OR_EMPTY.test(value.focusColor) &&
    (value.themeMode === "dark" || value.themeMode === "light") &&
    Number.isFinite(value.backgroundDim) &&
    value.backgroundDim >= 0 &&
    value.backgroundDim <= 1 &&
    Number.isFinite(value.panelOpacity) &&
    value.panelOpacity >= 0.55 &&
    value.panelOpacity <= 1 &&
    Number.isFinite(value.presenterScale) &&
    value.presenterScale >= 0.8 &&
    value.presenterScale <= 2
  );
}

/**
 * Applies one command. Returns `false` (and mutates nothing) when the command is
 * not valid in the current state; every guard runs before the first mutation.
 */
export function applyCommand(game: RoomGame, cmd: GameCommand, now: number): boolean {
  const { session } = game;
  switch (cmd.type) {
    case "select_question":
      if (session.open !== null) return false;
      if (cmd.autostart && !validAutostart(cmd.autostart)) return false;
      if (!session.openQuestion(cmd.theme, cmd.question)) return false;
      // `now` is the room's server clock: the read-delay and the deadline never use a host clock.
      if (cmd.autostart) session.armTimer(cmd.autostart.seconds, cmd.autostart.delay * 1000, now);
      game.verdict = null;
      return true;
    case "reveal_answer":
      if (!session.open || session.reveal) return false;
      session.revealAnswer();
      return true;
    case "pick_option":
      if (!session.open || session.reveal) return false;
      return session.pickOption(cmd.option);
    case "toggle_option":
      if (!session.open || session.reveal) return false;
      return session.toggleOption(cmd.option);
    case "award_points": {
      if (!session.open) return false;
      const teamName = session.currentTeam?.name;
      if (teamName === undefined) return false;
      if (cmd.autoReturn !== undefined && !isArmingDelay(cmd.autoReturn)) return false;
      const awarded = session.resolve(cmd.correct);
      // `now` is the room's server clock, like the autostart read-delay.
      game.verdict = newVerdict(
        { correct: cmd.correct, awarded, teamName },
        cmd.autoReturn ?? 0,
        now,
      );
      return true;
    }
    case "hold_verdict":
      // Already due on the room clock: the verdict is gone for every client, nothing to hold.
      if (!game.verdict || game.verdict.returnAt === null || verdictDue(game.verdict, now)) {
        return false;
      }
      game.verdict = holdVerdict(game.verdict);
      return true;
    case "continue":
      if (!game.verdict) return false;
      game.verdict = null;
      return true;
    case "cancel_question":
      if (!session.open) return false;
      session.cancelQuestion();
      return true;
    case "undo":
      if (!session.canUndo()) return false;
      game.verdict = null;
      return session.undoLastResolution();
    case "start_timer":
      return session.open !== null && session.startTimer(cmd.seconds, now);
    case "pause_timer":
      if (!session.open || !session.timerRunning) return false;
      session.pauseTimer(now);
      return true;
    case "resume_timer":
      return session.open !== null && session.resumeTimer(now);
    case "reset_timer":
      if (!session.open || session.timerDuration <= 0) return false;
      session.resetTimer();
      return true;
    case "adjust_score": {
      const team = session.team(cmd.teamId);
      if (!team || team.archived || !Number.isInteger(cmd.delta) || cmd.delta === 0) return false;
      if (Math.abs(cmd.delta) > SCORE_DELTA_MAX) return false;
      if (Math.abs(team.score + cmd.delta) > SCORE_ABS_MAX) return false;
      if (!session.adjustTeamScore(cmd.teamId, cmd.delta)) return false;
      // score-dialog.tsx onChange: any change on a finished game drops the verdict.
      if (session.isFinished()) game.verdict = null;
      return true;
    }
    case "set_turn":
      return session.setCurrentTeam(cmd.teamId);
    case "add_team":
      return session.addTeam(cmd.name) !== null;
    case "rename_team":
      return session.renameTeam(cmd.teamId, cmd.name);
    case "set_team_color":
      return session.setTeamColor(cmd.teamId, cmd.colorIndex);
    case "move_team":
      return session.moveTeam(cmd.teamId, cmd.direction);
    case "remove_team":
      return session.removeTeam(cmd.teamId);
    case "archive_team":
      return session.archiveTeam(cmd.teamId);
    case "restore_team":
      return session.restoreTeam(cmd.teamId);
    case "finish_early":
      if (session.isFinished()) return false;
      session.finishEarly();
      game.verdict = null;
      return true;
    case "restart":
      session.restart();
      game.verdict = null;
      return true;
    case "set_appearance":
      if (!isAppearance(cmd.appearance)) return false;
      game.appearance = { ...cmd.appearance };
      return true;
  }
}
