import { describe, expect, test } from "bun:test";
import { applyCommand, DEFAULT_APPEARANCE, type GameCommand, type RoomGame } from "./commands";
import { createDemoQuiz } from "./quiz";
import { GameSession } from "./session";

function newGame(): RoomGame {
  return {
    session: GameSession.create(createDemoQuiz(), ["A", "B"], "sess"),
    verdict: null,
    appearance: { ...DEFAULT_APPEARANCE },
  };
}

function run(game: RoomGame, ...cmds: GameCommand[]): boolean[] {
  return cmds.map((cmd) => applyCommand(game, cmd, 1000));
}

describe("applyCommand guards (false means no mutation)", () => {
  test("invalid transitions return false and leave state untouched", () => {
    const game = newGame();
    const before = JSON.stringify(game.session.toState(0));
    const invalid: GameCommand[] = [
      { type: "reveal_answer" },
      { type: "pick_option", option: 0 },
      { type: "award_points", correct: true },
      { type: "continue" },
      { type: "cancel_question" },
      { type: "undo" },
      { type: "start_timer", seconds: 10 },
      { type: "pause_timer" },
      { type: "resume_timer" },
      { type: "reset_timer" },
      { type: "select_question", theme: 99, question: 0 },
      { type: "adjust_score", teamId: "missing", delta: 10 },
      { type: "adjust_score", teamId: "team-1", delta: 10001 },
      { type: "adjust_score", teamId: "team-1", delta: 1.5 },
      { type: "set_turn", teamId: "missing" },
    ];
    for (const cmd of invalid) expect(applyCommand(game, cmd, 1)).toBe(false);
    expect(JSON.stringify(game.session.toState(0))).toBe(before);
    expect(game.verdict).toBeNull();
  });

  test("select needs no open question; reveal needs open and not revealed", () => {
    const game = newGame();
    expect(run(game, { type: "select_question", theme: 0, question: 0 })).toEqual([true]);
    expect(run(game, { type: "select_question", theme: 0, question: 1 })).toEqual([false]);
    expect(run(game, { type: "reveal_answer" }, { type: "reveal_answer" })).toEqual([true, false]);
  });

  test("award before reveal is allowed and sets the verdict; continue clears it", () => {
    const game = newGame();
    run(game, { type: "select_question", theme: 0, question: 0 });
    expect(run(game, { type: "award_points", correct: true })).toEqual([true]);
    expect(game.verdict).toEqual({
      correct: true,
      awarded: 100,
      teamName: "A",
      returnAt: null,
      returnMs: 0,
    });
    expect(game.session.teams[0]?.score).toBe(100);
    expect(run(game, { type: "continue" }, { type: "continue" })).toEqual([true, false]);
    expect(game.verdict).toBeNull();
  });

  test("select, undo, restart and finish clear the verdict", () => {
    const game = newGame();
    run(game, { type: "select_question", theme: 0, question: 0 });
    run(game, { type: "award_points", correct: false });
    run(game, { type: "select_question", theme: 0, question: 1 });
    expect(game.verdict).toBeNull();
    run(game, { type: "award_points", correct: true });
    expect(run(game, { type: "undo" })).toEqual([true]);
    expect(game.verdict).toBeNull();
    run(game, { type: "select_question", theme: 0, question: 1 });
    run(game, { type: "award_points", correct: true });
    run(game, { type: "restart" });
    expect(game.verdict).toBeNull();
    run(game, { type: "select_question", theme: 0, question: 0 });
    run(game, { type: "award_points", correct: true });
    expect(run(game, { type: "finish_early" })).toEqual([true]);
    expect(game.verdict).toBeNull();
    expect(game.session.stage).toBe("results");
    expect(run(game, { type: "finish_early" })).toEqual([false]);
  });

  test("score adjustment on a finished game drops the verdict (score-dialog parity)", () => {
    const game = newGame();
    game.verdict = { correct: true, awarded: 100, teamName: "A", returnAt: null, returnMs: 0 };
    expect(run(game, { type: "adjust_score", teamId: "team-1", delta: 10 })).toEqual([true]);
    expect(game.verdict).not.toBeNull();
    game.session.finishEarly();
    expect(run(game, { type: "adjust_score", teamId: "team-1", delta: 10 })).toEqual([true]);
    expect(game.verdict).toBeNull();
  });

  test("timer commands use the engine's own return values", () => {
    const game = newGame();
    run(game, { type: "select_question", theme: 0, question: 0 });
    expect(run(game, { type: "start_timer", seconds: 0 })).toEqual([false]);
    expect(run(game, { type: "start_timer", seconds: 301 })).toEqual([false]);
    expect(run(game, { type: "start_timer", seconds: 30 })).toEqual([true]);
    expect(game.session.timerDeadline).toBe(31000);
    expect(run(game, { type: "pause_timer" }, { type: "pause_timer" })).toEqual([true, false]);
    expect(run(game, { type: "resume_timer" }, { type: "resume_timer" })).toEqual([true, false]);
    expect(run(game, { type: "reset_timer" })).toEqual([true]);
  });

  test("appearance is range-checked", () => {
    const game = newGame();
    const bad = { ...DEFAULT_APPEARANCE, presenterScale: 5 };
    expect(run(game, { type: "set_appearance", appearance: bad })).toEqual([false]);
    const ok = { ...DEFAULT_APPEARANCE, themeMode: "light" as const, accentColor: "#ff0000" };
    expect(run(game, { type: "set_appearance", appearance: ok })).toEqual([true]);
    expect(game.appearance.themeMode).toBe("light");
  });
});

const select = (autostart?: { seconds: number; delay: 3 | 5 | 10 }): GameCommand => ({
  type: "select_question",
  theme: 0,
  question: 0,
  autostart,
});

describe("autostart (mirrors the operator's armTimer)", () => {
  const auto = { seconds: 30, delay: 5 as const };
  test("a plain select never arms a timer", () => {
    const game = newGame();
    run(game, select());
    expect(game.session.timerDuration).toBe(0);
    expect(game.session.timerWaiting).toBe(false);
  });

  test("select with autostart waits for the read-delay on the supplied (server) clock", () => {
    const game = newGame();
    expect(run(game, select(auto))).toEqual([true]);
    expect(game.session.timerWaiting).toBe(true);
    expect(game.session.timerStartsAt).toBe(1000 + 5000);
    expect(game.session.timerDeadline).toBeNull();
    expect(game.session.timerRemainingMs).toBe(30_000);
  });

  test("start now (resume) runs it, cancel autostart (reset) returns to a manual timer, pause is refused while waiting", () => {
    const now = newGame();
    run(now, select(auto));
    expect(run(now, { type: "pause_timer" })).toEqual([false]);
    expect(run(now, { type: "resume_timer" })).toEqual([true]);
    expect(now.session.timerWaiting).toBe(false);
    expect(now.session.timerDeadline).toBe(1000 + 30_000);

    const cancel = newGame();
    run(cancel, select(auto));
    expect(run(cancel, { type: "reset_timer" })).toEqual([true]);
    expect(cancel.session.timerWaiting).toBe(false);
    expect(cancel.session.timerDeadline).toBeNull();
    expect(cancel.session.timerRemainingMs).toBe(30_000);
  });

  test("a finished read-delay settles from absolute timestamps", () => {
    const game = newGame();
    run(game, select(auto));
    expect(game.session.tickTimer(5999)).toBe(false);
    expect(game.session.tickTimer(6000)).toBe(true);
    expect(game.session.timerDeadline).toBe(6000 + 30_000);
  });

  test("an invalid autostart is refused before anything changes", () => {
    const game = newGame();
    const before = JSON.stringify(game.session.toState(0));
    for (const bad of [
      { seconds: 0, delay: 5 as const },
      { seconds: 301, delay: 5 as const },
      { seconds: 30, delay: 4 as unknown as 5 },
    ]) {
      expect(run(game, select(bad))).toEqual([false]);
    }
    expect(JSON.stringify(game.session.toState(0))).toBe(before);
  });
});

describe("parity with direct GameSession calls (scenario 24)", () => {
  test("a scripted game ends in the same state through both paths", () => {
    const game = newGame();
    const direct = GameSession.create(createDemoQuiz(), ["A", "B"], "sess");
    run(
      game,
      { type: "select_question", theme: 0, question: 0 },
      { type: "reveal_answer" },
      { type: "award_points", correct: true },
      { type: "continue" },
      { type: "select_question", theme: 1, question: 1 },
      { type: "award_points", correct: false },
      { type: "undo" },
      { type: "set_turn", teamId: "team-2" },
      { type: "adjust_score", teamId: "team-1", delta: -50 },
    );
    direct.openQuestion(0, 0);
    direct.revealAnswer();
    direct.resolve(true);
    direct.openQuestion(1, 1);
    direct.resolve(false);
    direct.undoLastResolution();
    direct.setCurrentTeam("team-2");
    direct.adjustTeamScore("team-1", -50);
    expect(game.session.toState(0)).toEqual(direct.toState(0));
  });
});

function resolved(): GameSession {
  const session = GameSession.create(createDemoQuiz(), ["A", "B"], "sess");
  session.openQuestion(0, 0);
  session.resolve(true);
  return session;
}

describe("lastUndo persistence (blast radius of the only GameSession change)", () => {
  test("undo survives a toState/fromState round trip", () => {
    const restored = GameSession.fromState(JSON.parse(JSON.stringify(resolved().toState(0))));
    expect(restored?.canUndo()).toBe(true);
    expect(restored?.undoLastResolution()).toBe(true);
    expect(restored?.teams[0]?.score).toBe(0);
    expect(restored?.answeredCount).toBe(0);
  });

  test("an old session without lastUndo loads with undo off", () => {
    const state = resolved().toState(0) as unknown as Record<string, unknown>;
    delete state["lastUndo"];
    const restored = GameSession.fromState(state);
    expect(restored).not.toBeNull();
    expect(restored?.canUndo()).toBe(false);
  });

  test("the only difference in the saved shape is the optional lastUndo key", () => {
    const fresh = GameSession.create(createDemoQuiz(), ["A", "B"], "sess").toState(0);
    expect("lastUndo" in fresh).toBe(false);
    const state = resolved().toState(0);
    const { lastUndo, ...rest } = state;
    expect(lastUndo).toEqual({ themeIndex: 0, questionIndex: 0, teamId: "team-1", awarded: 100 });
    expect(Object.keys(rest).toSorted()).toEqual(Object.keys(fresh).toSorted());
  });

  test("an invalid or unanswered lastUndo is ignored", () => {
    const base = resolved().toState(0) as unknown as Record<string, unknown>;
    const bad: unknown[] = [
      { themeIndex: 0, questionIndex: 3, teamId: "team-1", awarded: 100 },
      { themeIndex: 0, questionIndex: 0, teamId: "missing", awarded: 100 },
      { themeIndex: 0, questionIndex: 0, teamId: "team-1", awarded: -5 },
      { themeIndex: 0, questionIndex: 0, teamId: "team-1", awarded: 1.5 },
      { themeIndex: "0", questionIndex: 0, teamId: "team-1", awarded: 1 },
      "x",
      7,
      null,
    ];
    for (const lastUndo of bad) {
      const restored = GameSession.fromState({ ...base, lastUndo });
      expect(restored?.canUndo()).toBe(false);
    }
  });
});

describe("verdict auto-return (server clock)", () => {
  test("award arms a countdown from `now`; hold cancels; bad delay mutates nothing", () => {
    const game = newGame();
    run(game, { type: "select_question", theme: 0, question: 0 });
    const before = JSON.stringify(game.session.toState(0));
    // @ts-expect-error 4 s is not a settings choice
    expect(applyCommand(game, { type: "award_points", correct: true, autoReturn: 4 }, 1000)).toBe(
      false,
    );
    expect(JSON.stringify(game.session.toState(0))).toBe(before);
    expect(run(game, { type: "award_points", correct: false, autoReturn: 5 })).toEqual([true]);
    expect(game.verdict).toMatchObject({ correct: false, returnAt: 6000, returnMs: 5000 });
    // due at 6000 on the server clock: too late to hold
    expect(applyCommand(game, { type: "hold_verdict" }, 6000)).toBe(false);
    expect(game.verdict?.returnAt).toBe(6000);
    expect(run(game, { type: "hold_verdict" }, { type: "hold_verdict" })).toEqual([true, false]);
    expect(game.verdict?.returnAt).toBeNull();
    expect(run(game, { type: "continue" })).toEqual([true]);
    expect(run(game, { type: "hold_verdict" })).toEqual([false]);
  });
});

describe("team management commands reference stable ids", () => {
  test("add, rename, color, move, adjust, remove, archive and restore", () => {
    const game = newGame();
    expect(run(game, { type: "add_team" })).toEqual([true]);
    expect(game.session.teams[2]).toMatchObject({ id: "team-3", score: 0 });
    expect(run(game, { type: "rename_team", teamId: "team-3", name: "C" })).toEqual([true]);
    expect(run(game, { type: "rename_team", teamId: "team-3", name: "a" })).toEqual([false]);
    expect(run(game, { type: "set_team_color", teamId: "team-3", colorIndex: 5 })).toEqual([true]);
    expect(run(game, { type: "move_team", teamId: "team-3", direction: "up" })).toEqual([true]);
    expect(game.session.activeTeams.map((team) => team.id)).toEqual(["team-1", "team-3", "team-2"]);
    expect(run(game, { type: "adjust_score", teamId: "team-3", delta: 50 })).toEqual([true]);
    expect(game.session.team("team-3")?.score).toBe(50);
    expect(run(game, { type: "set_turn", teamId: "team-3" })).toEqual([true]);
    expect(game.session.currentTeamId).toBe("team-3");
    expect(run(game, { type: "archive_team", teamId: "team-3" })).toEqual([true]);
    expect(game.session.activeTeams.map((team) => team.id)).toEqual(["team-1", "team-2"]);
    expect(run(game, { type: "restore_team", teamId: "team-3" })).toEqual([true]);
    expect(game.session.activeTeams.map((team) => team.id)).toEqual(["team-1", "team-3", "team-2"]);
    expect(run(game, { type: "remove_team", teamId: "team-1" })).toEqual([true]);
    expect(game.session.activeTeams.map((team) => team.id)).toEqual(["team-3", "team-2"]);
  });

  test("invalid team commands leave the state untouched", () => {
    const game = newGame();
    const before = JSON.stringify(game.session.toState(0));
    const invalid: GameCommand[] = [
      { type: "rename_team", teamId: "missing", name: "X" },
      { type: "rename_team", teamId: "team-1", name: "" },
      { type: "rename_team", teamId: "team-1", name: "b" },
      { type: "set_team_color", teamId: "team-1", colorIndex: 12 },
      { type: "set_team_color", teamId: "team-1", colorIndex: 1.5 },
      { type: "set_team_color", teamId: "missing", colorIndex: 1 },
      { type: "move_team", teamId: "team-1", direction: "up" },
      { type: "move_team", teamId: "missing", direction: "down" },
      { type: "remove_team", teamId: "team-1" },
      { type: "archive_team", teamId: "team-1" },
      { type: "restore_team", teamId: "team-1" },
      { type: "adjust_score", teamId: "missing", delta: 10 },
      { type: "set_turn", teamId: "missing" },
    ];
    for (const cmd of invalid) expect(applyCommand(game, cmd, 1)).toBe(false);
    expect(JSON.stringify(game.session.toState(0))).toBe(before);
  });

  test("archived metadata commands and removing the last active team are refused", () => {
    const game: RoomGame = {
      session: GameSession.create(createDemoQuiz(), ["A", "B", "C"], "sess"),
      verdict: null,
      appearance: { ...DEFAULT_APPEARANCE },
    };
    run(
      game,
      { type: "rename_team", teamId: "team-1", name: "Old" },
      { type: "set_team_color", teamId: "team-1", colorIndex: 5 },
      { type: "adjust_score", teamId: "team-1", delta: 100 },
      { type: "adjust_score", teamId: "team-2", delta: 100 },
      { type: "archive_team", teamId: "team-1" },
      { type: "archive_team", teamId: "team-2" },
    );
    const before = JSON.stringify(game.session.toState(0));
    const stale: GameCommand[] = [
      { type: "rename_team", teamId: "team-1", name: "Nope" },
      { type: "set_team_color", teamId: "team-1", colorIndex: 9 },
      { type: "remove_team", teamId: "team-3" },
    ];
    for (const cmd of stale) expect(applyCommand(game, cmd, 1)).toBe(false);
    expect(JSON.stringify(game.session.toState(0))).toBe(before);
    expect(game.session.activeTeams.map((team) => team.id)).toEqual(["team-3"]);
    expect(game.session.currentTeamId).toBe("team-3");
  });

  test("restart drops archived teams while preserving active ids, names and colours", () => {
    const game: RoomGame = {
      session: GameSession.create(createDemoQuiz(), ["A", "B", "C"], "sess"),
      verdict: null,
      appearance: { ...DEFAULT_APPEARANCE },
    };
    run(
      game,
      { type: "rename_team", teamId: "team-2", name: "Beta" },
      { type: "set_team_color", teamId: "team-2", colorIndex: 7 },
      { type: "adjust_score", teamId: "team-1", delta: 100 },
      { type: "archive_team", teamId: "team-1" },
    );
    expect(run(game, { type: "restart" })).toEqual([true]);
    expect(
      game.session.teams.map(({ id, name, colorIndex, score }) => ({
        id,
        name,
        colorIndex,
        score,
      })),
    ).toEqual([
      { id: "team-2", name: "Beta", colorIndex: 7, score: 0 },
      { id: "team-3", name: "C", colorIndex: 2, score: 0 },
    ]);
  });

  test("undo across commands restores the scoring team id", () => {
    const game = newGame();
    run(game, { type: "select_question", theme: 0, question: 0 });
    expect(run(game, { type: "award_points", correct: true })).toEqual([true]);
    expect(game.session.team("team-1")?.score).toBe(100);
    expect(run(game, { type: "move_team", teamId: "team-2", direction: "up" })).toEqual([true]);
    expect(run(game, { type: "add_team", name: "C" })).toEqual([true]);
    expect(run(game, { type: "archive_team", teamId: "team-1" })).toEqual([true]);
    expect(run(game, { type: "undo" })).toEqual([true]);
    expect(game.session.team("team-1")?.score).toBe(0);
    expect(game.session.isAnswered(0, 0)).toBe(false);
    expect(game.session.currentTeamId).toBe("team-3");
  });
});
