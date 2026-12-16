import { describe, expect, test } from "bun:test";
import type { Team } from "../contracts/session";
import { createDemoQuiz } from "./quiz";
import { GameSession, questionKey } from "./session";

function teamAt(session: GameSession, index: number): Team {
  const team = session.teams[index];
  if (!team) throw new Error("нет команды");
  return team;
}

describe("team setup", () => {
  test("clamps to 2-12 teams and disambiguates duplicate names", () => {
    const one = GameSession.create(createDemoQuiz(), ["A"]);
    expect(one.teams).toHaveLength(2);
    expect(one.teams[1]?.name).toBe("Команда 2");

    const many = GameSession.create(createDemoQuiz(), ["A", "a", "", "B", "C", "D"]);
    expect(many.teams).toHaveLength(6);
    expect(many.teams[0]?.name).toBe("A");
    expect(many.teams[1]?.name).toBe("a (2)");
    expect(many.teams[2]?.name).toBe("Команда 3");
    expect(many.teams.map((team) => team.colorIndex)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("creates and restores 2, 5, 6 and 12 teams, rejects 1 and 13", () => {
    for (const count of [2, 5, 6, 12]) {
      const names = Array.from({ length: count }, (_, i) => `T${i}`);
      const session = GameSession.create(createDemoQuiz(), names);
      expect(session.teams).toHaveLength(count);
      expect(new Set(session.teams.map((team) => team.colorIndex)).size).toBe(count);
      expect(GameSession.fromState(session.toState())?.teams).toHaveLength(count);
    }
    const state = GameSession.create(createDemoQuiz(), ["A", "B"]).toState();
    const withTeams = (n: number) => ({
      ...state,
      teams: Array.from({ length: n }, (_, i) => ({ name: `T${i}`, score: 0, colorIndex: i })),
    });
    expect(GameSession.fromState(withTeams(1))).toBeNull();
    expect(GameSession.fromState(withTeams(13))).toBeNull();
    expect(GameSession.create(createDemoQuiz(), Array(20).fill("x")).teams).toHaveLength(12);
  });

  test("invisible characters in a team name fall back to a default", () => {
    const session = GameSession.create(createDemoQuiz(), ["\u200b", "B"]);
    expect(session.teams[0]?.name).toBe("Команда 1");
  });
});

describe("round flow and scoring", () => {
  test("a correct text answer awards the value and passes the turn", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    expect(session.stage).toBe("board");
    expect(session.openQuestion(0, 0)).toBe(true);
    expect(session.stage).toBe("question");
    expect(session.currentValue()).toBe(100);
    expect(session.currentTeam?.name).toBe("A");
    expect(session.reveal).toBe(false);
    session.revealAnswer();
    expect(session.reveal).toBe(true);
    expect(session.resolve(true)).toBe(100);
    expect(teamAt(session, 0).score).toBe(100);
    expect(session.isAnswered(0, 0)).toBe(true);
    expect(session.currentTeam?.name).toBe("B");
    expect(session.stage).toBe("board");
    expect(session.open).toBeNull();
    expect(session.reveal).toBe(false);
  });

  test("resolving the same question twice never double-scores", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    expect(session.resolve(true)).toBe(100);
    expect(session.resolve(true)).toBe(0);
    expect(teamAt(session, 0).score).toBe(100);
    expect(session.answeredCount).toBe(1);
  });

  test("a wrong answer marks the cell played but awards nothing", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(1, 2);
    expect(session.currentValue()).toBe(300);
    expect(session.resolve(false)).toBe(0);
    expect(teamAt(session, 0).score).toBe(0);
    expect(session.isAnswered(1, 2)).toBe(true);
  });

  test("answered cells cannot be reopened", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(false);
    expect(session.openQuestion(0, 0)).toBe(false);
    expect(session.openQuestion(99, 0)).toBe(false);
  });

  test("choice picks reveal and resolve by explicit verdict", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    expect(session.pickOption(0)).toBe(true);
    expect(session.pickedOption).toBe(0);
    expect(session.reveal).toBe(true);
    expect(session.pickOption(-1)).toBe(false);
    expect(session.resolve(true)).toBe(100);
  });

  test("cancel leaves the cell unplayed", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 3);
    session.cancelQuestion();
    expect(session.open).toBeNull();
    expect(session.isAnswered(0, 3)).toBe(false);
    expect(session.stage).toBe("board");
  });
});

describe("undo, score adjust and finish", () => {
  test("undo restores score, cell and turn", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    expect(teamAt(session, 0).score).toBe(100);
    expect(session.currentTeam?.name).toBe("B");
    expect(session.canUndo()).toBe(true);
    expect(session.undoLastResolution()).toBe(true);
    expect(teamAt(session, 0).score).toBe(0);
    expect(session.isAnswered(0, 0)).toBe(false);
    expect(session.currentTeam?.name).toBe("A");
    expect(session.currentValue()).toBe(0);
    expect(session.canUndo()).toBe(false);
  });

  test("manual score adjustment is clamped to valid teams", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    expect(session.adjustTeamScore("team-1", 500)).toBe(true);
    expect(teamAt(session, 0).score).toBe(500);
    expect(session.adjustTeamScore("team-1", -200)).toBe(true);
    expect(teamAt(session, 0).score).toBe(300);
    expect(session.adjustTeamScore("missing", 100)).toBe(false);
  });

  test("a restored pick needs a reveal: an unrevealed pick is dropped", () => {
    const quiz = createDemoQuiz();
    let at: [number, number] | null = null;
    quiz.themes.forEach((theme, ti) =>
      theme.questions.forEach((q, qi) => {
        if (!at && q.type === "choice") at = [ti, qi];
      }),
    );
    if (!at) throw new Error("no choice question");
    const session = GameSession.create(quiz, ["A", "B"]);
    session.openQuestion(at[0], at[1]);
    const state = { ...session.toState(), pickedOption: 1 };
    expect(GameSession.fromState({ ...state, reveal: false })?.pickedOption).toBeNull();
    expect(GameSession.fromState({ ...state, reveal: true })?.pickedOption).toBe(1);
  });

  test("the host can hand the turn to another team", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    expect(session.setCurrentTeam("team-2")).toBe(true);
    expect(session.currentTeam?.name).toBe("B");
    expect(session.setCurrentTeam("missing")).toBe(false);
    expect(session.setCurrentTeam("")).toBe(false);
    expect(session.currentTeam?.name).toBe("B");
    expect(GameSession.fromState(session.toState())?.currentTeam?.name).toBe("B");
  });

  test("the optional timer starts, pauses, resumes and survives a reload", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    expect(session.startTimer(60, 1_000)).toBe(true);
    expect(session.timerRunning).toBe(true);
    expect(session.timerRemaining(11_000)).toBe(50_000);
    expect(session.timerRemaining(0)).toBe(60_000);
    session.pauseTimer(11_000);
    expect(session.timerRunning).toBe(false);
    expect(session.timerRemaining(99_999)).toBe(50_000);
    expect(session.resumeTimer(20_000)).toBe(true);
    expect(session.timerRemaining(30_000)).toBe(40_000);

    const restored = GameSession.fromState(session.toState(30_000));
    expect(restored?.timerDuration).toBe(60);
    expect(restored?.timerDeadline).toBe(70_000);
    expect(restored?.timerRemaining(40_000)).toBe(30_000);

    session.resetTimer();
    expect(session.timerRunning).toBe(false);
    expect(session.timerRemaining(1)).toBe(60_000);
    session.resolve(false);
    expect(session.timerDuration).toBe(0);
    expect(session.timerRunning).toBe(false);
    expect(session.startTimer(0)).toBe(false);
    expect(session.startTimer(999)).toBe(false);
  });

  test("autostart waits through the read-delay, then runs without revealing or resolving", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    expect(session.armTimer(30, 5_000, 1_000)).toBe(true);
    expect(session.timerWaiting).toBe(true);
    expect(session.timerRunning).toBe(false);
    expect(session.timerRemaining(3_000)).toBe(30_000);
    expect(session.tickTimer(5_999)).toBe(false);
    // a reload during the wait keeps the wait
    const mid = GameSession.fromState(session.toState(4_000));
    expect(mid?.timerWaiting).toBe(true);
    expect(session.tickTimer(6_000)).toBe(true);
    expect(session.timerWaiting).toBe(false);
    expect(session.timerRunning).toBe(true);
    expect(session.timerRemaining(16_000)).toBe(20_000);
    expect(session.tickTimer(99_000)).toBe(false);
    // expiry changes nothing about the question
    expect(session.timerRemaining(99_000)).toBe(0);
    expect(session.reveal).toBe(false);
    expect(session.open).not.toBeNull();
    expect(session.answeredCount).toBe(0);
  });

  test("the host can cancel or short-cut the read-delay", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.armTimer(30, 5_000, 0);
    session.resetTimer();
    expect(session.timerWaiting).toBe(false);
    expect(session.tickTimer(10_000)).toBe(false);
    expect(session.timerRunning).toBe(false);
    session.armTimer(30, 5_000, 0);
    expect(session.resumeTimer(1_000)).toBe(true);
    expect(session.timerWaiting).toBe(false);
    expect(session.timerRemaining(2_000)).toBe(29_000);
    expect(session.armTimer(0, 5_000)).toBe(false);
  });

  test("a save from before autostart loads unchanged and never waits", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.startTimer(60, 1_000);
    const old: Record<string, unknown> = { ...session.toState(2_000) };
    delete old.timerStartsAt;
    const restored = GameSession.fromState(old);
    expect(restored?.timerWaiting).toBe(false);
    expect(restored?.timerDeadline).toBe(61_000);
    expect(restored?.open).toEqual({ themeIndex: 0, questionIndex: 0 });
  });

  test("playing every question finishes the game and produces standings", () => {
    const quiz = createDemoQuiz();
    const session = GameSession.create(quiz, ["A", "B"]);
    let expected = 0;
    quiz.themes.forEach((theme, themeIndex) => {
      theme.questions.forEach((_, questionIndex) => {
        expect(session.openQuestion(themeIndex, questionIndex)).toBe(true);
        expected += session.currentValue();
        session.resolve(true);
      });
    });
    expect(session.totalQuestions).toBe(25);
    expect(session.answeredCount).toBe(25);
    expect(session.isFinished()).toBe(true);
    expect(session.stage).toBe("results");
    expect(teamAt(session, 0).score + teamAt(session, 1).score).toBe(expected);
    expect(session.rankedTeams()).toHaveLength(2);
    expect(session.isTie || session.winner).toBeTruthy();
  });

  test("finishing early marks every cell played and shows results", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    session.finishEarly();
    expect(session.isFinished()).toBe(true);
    expect(session.stage).toBe("results");
    expect(session.answeredCount).toBe(25);
    expect(teamAt(session, 0).score).toBe(100);
    expect(session.canUndo()).toBe(false);
  });

  test("restart clears scores and the board", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    session.restart();
    expect(session.answeredCount).toBe(0);
    expect(teamAt(session, 0).score).toBe(0);
    expect(session.currentTeamIndex).toBe(0);
    expect(session.canUndo()).toBe(false);
  });
});

describe("persistence round trip", () => {
  test("state survives serialization with scores, board and turn", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    session.openQuestion(1, 1);
    session.resolve(false);
    session.openQuestion(2, 3);
    session.revealAnswer();
    const state = session.toState(1234);
    expect(state.answered).toEqual([questionKey(0, 0), questionKey(1, 1)]);
    expect(state.updatedAt).toBe(1234);
    expect(state.open).toEqual({ themeIndex: 2, questionIndex: 3 });
    expect(state.reveal).toBe(true);

    const restored = GameSession.fromState(state);
    expect(restored).not.toBeNull();
    if (!restored) throw new Error("сессия не восстановилась");
    expect(restored.teams.map((team) => team.score)).toEqual(
      session.teams.map((team) => team.score),
    );
    expect(restored.answeredCount).toBe(2);
    expect(restored.currentTeamIndex).toBe(session.currentTeamIndex);
    expect(restored.quiz.title).toBe(session.quiz.title);
    expect(restored.stage).toBe("question");
    expect(restored.reveal).toBe(true);
    expect(restored.currentValue()).toBe(400);
  });

  test("malformed state is rejected without throwing", () => {
    expect(GameSession.fromState(null)).toBeNull();
    expect(GameSession.fromState({ schema: 9 })).toBeNull();
    expect(GameSession.fromState({ schema: 1, sessionId: "s", quizId: "q", teams: [] })).toBeNull();
  });

  test("corrupt answered keys cannot inflate progress", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    const state = session.toState();
    state.answered = ["0:0", "99:0", "nope", "0:0"];
    state.open = null;
    const restored = GameSession.fromState(state);
    expect(restored).not.toBeNull();
    expect(restored?.answeredCount).toBe(1);
    expect(restored?.isFinished()).toBe(false);
  });

  test("a compact checkpoint carries all game state without the quiz and hydrates with its quiz", () => {
    const quiz = createDemoQuiz();
    const session = GameSession.create(quiz, ["A", "B", "C"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    session.addTeam("D");
    session.adjustTeamScore("team-4", 300);
    session.archiveTeam("team-4");
    session.setTeamColor("team-2", 5);
    session.openQuestion(1, 2);
    session.revealAnswer();
    session.startTimer(60, 5_000);
    const revision = "a".repeat(64);
    const checkpoint = session.toCheckpoint(revision, 777);

    expect(checkpoint.version).toBe(1);
    expect(checkpoint.sessionId).toBe(session.sessionId);
    expect(checkpoint.quizId).toBe(quiz.id);
    expect(checkpoint.quizRevision).toBe(revision);
    expect("quiz" in checkpoint).toBe(false);
    expect(checkpoint.teams.find((team) => team.id === "team-4")?.archived).toBe(true);
    expect(checkpoint.answerHistory).toHaveLength(1);
    expect(checkpoint.lastUndo?.teamId).toBe("team-1");
    expect(checkpoint.currentTeamId).toBe("team-2");
    expect(checkpoint.reveal).toBe(true);
    expect(checkpoint.timerDeadline).toBe(session.timerDeadline);

    const restored = GameSession.fromCheckpoint(JSON.parse(JSON.stringify(checkpoint)), quiz);
    expect(restored).not.toBeNull();
    expect(restored?.toCheckpoint(revision, 777)).toEqual(checkpoint);
    expect(restored?.toState(777)).toEqual(session.toState(777));
    expect(restored?.timerRemaining(10_000)).toBe(session.timerRemaining(10_000));

    expect(GameSession.fromCheckpoint({ ...checkpoint, version: 2 }, quiz)).toBeNull();
    expect(GameSession.fromCheckpoint({ ...checkpoint, quizRevision: "../x" }, quiz)).toBeNull();
    expect(
      GameSession.fromCheckpoint({ ...checkpoint, quizRevision: "A".repeat(64) }, quiz),
    ).toBeNull();
    expect(
      GameSession.fromCheckpoint({ ...checkpoint, quizRevision: "a".repeat(63) }, quiz),
    ).toBeNull();
    expect(GameSession.fromCheckpoint({ ...checkpoint, deleted: true }, quiz)).toBeNull();
    expect(GameSession.fromCheckpoint(checkpoint, { ...quiz, id: "other" })).toBeNull();
    expect(() => session.toCheckpoint("bad/rev")).toThrow();
    expect(() => session.toCheckpoint("A".repeat(64))).toThrow();
  });
});

describe("dynamic team management", () => {
  test("stable ids, deterministic legacy ids, turn and undo references", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    expect(session.teams.map((team) => team.id)).toEqual(["team-1", "team-2", "team-3"]);
    session.openQuestion(0, 0);
    expect(session.resolve(true)).toBe(100);
    session.openQuestion(0, 1);
    expect(session.resolve(false)).toBe(0);
    expect(session.currentTeamId).toBe("team-3");
    const state = session.toState(0);
    expect(state.currentTeamId).toBe("team-3");
    expect(state.answerHistory?.map((record) => record.teamId)).toEqual(["team-1", "team-2"]);
    expect(state.lastUndo).toEqual({
      themeIndex: 0,
      questionIndex: 1,
      teamId: "team-2",
      awarded: 0,
    });
    expect("currentTeamIndex" in state).toBe(false);

    // A pre-identity save: no ids, positional turn and positional undo.
    const legacy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
    for (const team of legacy["teams"] as Record<string, unknown>[]) delete team["id"];
    delete legacy["currentTeamId"];
    delete legacy["answerHistory"];
    delete legacy["lastUndo"];
    legacy["currentTeamIndex"] = 2;
    legacy["lastUndo"] = { themeIndex: 0, questionIndex: 1, teamIndex: 1, awarded: 0 };
    const loaded = GameSession.fromState(legacy);
    expect(loaded?.teams.map((team) => team.id)).toEqual(["team-1", "team-2", "team-3"]);
    expect(loaded?.currentTeamId).toBe("team-3");
    expect(loaded?.canUndo()).toBe(true);
    const saved = loaded?.toState(0);
    expect(saved?.lastUndo?.teamId).toBe("team-2");
    const reloaded = GameSession.fromState(JSON.parse(JSON.stringify(saved)));
    expect(reloaded?.teams.map((team) => team.id)).toEqual(["team-1", "team-2", "team-3"]);
    expect(reloaded?.toState(0).teams).toEqual(saved?.teams);
    expect(reloaded?.currentTeamId).toBe("team-3");
  });

  test("add respects the 12-team limit, starts at zero, appends and validates rename/color", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    const added = session.addTeam();
    expect(added).toMatchObject({ name: "Команда 3", score: 0, colorIndex: 2 });
    expect(session.activeTeams.map((team) => team.name)).toEqual(["A", "B", "Команда 3"]);
    expect(session.addTeam("")).toBeNull();
    expect(session.addTeam("a")).toBeNull();
    const named = session.addTeam("Delta");
    expect(named?.name).toBe("Delta");
    expect(session.addTeam("delta")).toBeNull();
    expect(session.renameTeam(named?.id ?? "", "B")).toBe(false);
    expect(session.renameTeam(named?.id ?? "", "  ")).toBe(false);
    expect(session.renameTeam("missing", "X")).toBe(false);
    expect(session.renameTeam(named?.id ?? "", " Дельта ")).toBe(true);
    expect(session.team(named?.id ?? "")?.name).toBe("Дельта");
    expect(session.setTeamColor(named?.id ?? "", 11)).toBe(true);
    expect(session.setTeamColor(named?.id ?? "", 12)).toBe(false);
    expect(session.setTeamColor(named?.id ?? "", -1)).toBe(false);
    expect(session.setTeamColor("missing", 1)).toBe(false);
    const state = session.toState(0);
    expect(state.teams.find((team) => team.id === named?.id)?.colorIndex).toBe(11);
    expect(GameSession.fromState(state)?.team(named?.id ?? "")?.colorIndex).toBe(11);
    while (session.teams.length < 12) expect(session.addTeam()).not.toBeNull();
    expect(session.addTeam()).toBeNull();
  });

  test("reorder keeps the current turn and skips archived teams", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    expect(session.setCurrentTeam("team-1")).toBe(true);
    expect(session.moveTeam("team-3", "up")).toBe(true);
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-1", "team-3", "team-2"]);
    expect(session.currentTeamId).toBe("team-1");
    expect(session.moveTeam("team-1", "up")).toBe(false);
    expect(session.moveTeam("team-2", "down")).toBe(false);
    expect(session.setTeamColor("team-3", 7)).toBe(true);
    expect(session.adjustTeamScore("team-3", 100)).toBe(true);
    expect(session.archiveTeam("team-3")).toBe(true);
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-1", "team-2"]);
    expect(session.moveTeam("team-1", "down")).toBe(true);
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-2", "team-1"]);
    expect(session.teams.map((team) => team.id)).toEqual(["team-2", "team-3", "team-1"]);
    expect(session.currentTeamId).toBe("team-1");
    expect(session.restoreTeam("team-3")).toBe(true);
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-2", "team-3", "team-1"]);
  });

  test("cannot remove the last active team or edit archived team metadata", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    expect(session.adjustTeamScore("team-1", 100)).toBe(true);
    expect(session.adjustTeamScore("team-2", 100)).toBe(true);
    expect(session.renameTeam("team-1", "Old")).toBe(true);
    expect(session.setTeamColor("team-1", 5)).toBe(true);
    expect(session.archiveTeam("team-1")).toBe(true);
    expect(session.archiveTeam("team-2")).toBe(true);
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-3"]);
    const before = session.toState(0);
    expect(session.removeTeam("team-3")).toBe(false);
    expect(session.renameTeam("team-1", "Nope")).toBe(false);
    expect(session.setTeamColor("team-1", 9)).toBe(false);
    expect(session.team("team-1")).toMatchObject({
      name: "Old",
      colorIndex: 5,
      archived: true,
    });
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-3"]);
    expect(session.currentTeamId).toBe("team-3");
    expect(session.toState(0).teams).toEqual(before.teams);
    expect(GameSession.fromState(session.toState(0))).not.toBeNull();
  });

  test("restart drops archived teams and preserves active ids, names and colours", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    expect(session.renameTeam("team-2", "Beta")).toBe(true);
    expect(session.setTeamColor("team-2", 7)).toBe(true);
    expect(session.archiveTeam("team-1")).toBe(true);
    session.restart();
    expect(
      session.teams.map(({ id, name, colorIndex, score }) => ({ id, name, colorIndex, score })),
    ).toEqual([
      { id: "team-2", name: "Beta", colorIndex: 7, score: 0 },
      { id: "team-3", name: "C", colorIndex: 2, score: 0 },
    ]);
    expect(session.archivedTeams).toEqual([]);
    expect(session.currentTeamId).toBe("team-2");
    expect(session.answeredCount).toBe(0);
    expect(session.answerHistory).toEqual([]);
    expect(GameSession.fromState(session.toState(0))?.teams.map((team) => team.id)).toEqual([
      "team-2",
      "team-3",
    ]);
  });

  test("restarted returns a fresh session identity without mutating the finished game", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    session.archiveTeam("team-1");
    const before = session.toState(0);
    const next = session.restarted();
    expect(next).not.toBe(session);
    expect(next.sessionId).not.toBe(session.sessionId);
    expect(session.toState(0)).toEqual(before);
    expect(next.archivedTeams).toEqual([]);
    expect(next.currentTeamId).toBe("team-2");
    expect(next.answeredCount).toBe(0);
    expect(next.teams.map(({ id, name, score }) => ({ id, name, score }))).toEqual([
      { id: "team-2", name: "B", score: 0 },
      { id: "team-3", name: "C", score: 0 },
    ]);
    expect(GameSession.fromState(next.toState(0))?.sessionId).toBe(next.sessionId);
  });

  test("restart with one active keeps it and adds a default team so the save reloads", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    expect(session.adjustTeamScore("team-1", 100)).toBe(true);
    expect(session.archiveTeam("team-1")).toBe(true);
    expect(session.activeTeams.map((team) => team.id)).toEqual(["team-2"]);
    session.restart();
    expect(
      session.teams.map(({ id, name, colorIndex, score }) => ({ id, name, colorIndex, score })),
    ).toEqual([
      { id: "team-2", name: "B", colorIndex: 1, score: 0 },
      { id: "team-1", name: "Команда 2", colorIndex: 0, score: 0 },
    ]);
    expect(session.archivedTeams).toEqual([]);
    expect(session.currentTeamId).toBe("team-2");
    const restored = GameSession.fromState(session.toState(0));
    expect(restored?.activeTeams.map((team) => team.id)).toEqual(["team-2", "team-1"]);
    expect(restored?.currentTeamId).toBe("team-2");
  });

  test("remove is only for unused teams, archive only for teams with history", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C", "D"]);
    expect(session.removeTeam("team-1")).toBe(true);
    expect(session.teams.map((team) => team.id)).toEqual(["team-2", "team-3", "team-4"]);
    // Two total teams cannot drop below the minimum.
    expect(session.removeTeam("team-2")).toBe(true);
    expect(session.teams.map((team) => team.id)).toEqual(["team-3", "team-4"]);
    expect(session.removeTeam("team-3")).toBe(false);
    // A team with an answer cannot be removed; it can be archived and restored.
    const scoring = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    scoring.openQuestion(0, 0);
    scoring.resolve(true);
    expect(scoring.removeTeam("team-1")).toBe(false);
    expect(scoring.archiveTeam("team-1")).toBe(true);
    expect(scoring.activeTeams.map((team) => team.id)).toEqual(["team-2", "team-3"]);
    expect(scoring.team("team-1")?.score).toBe(100);
    expect(scoring.answerHistory).toEqual([
      { themeIndex: 0, questionIndex: 0, teamId: "team-1", awarded: 100 },
    ]);
    expect(scoring.rankedTeams().map((team) => team.id)).toEqual(["team-2", "team-3"]);
    expect(scoring.winner?.id).toBe("team-2");
    expect(scoring.canUndo()).toBe(true);
    expect(scoring.restoreTeam("team-1")).toBe(true);
    expect(scoring.activeTeams[0]?.id).toBe("team-1");
    expect(scoring.team("team-1")?.score).toBe(100);
    // An untouched team can be archived only when it has history; manual score counts.
    const untouched = GameSession.create(createDemoQuiz(), ["A", "B"]);
    expect(untouched.archiveTeam("team-1")).toBe(false);
    expect(untouched.adjustTeamScore("team-1", 100)).toBe(true);
    expect(untouched.archiveTeam("team-1")).toBe(true);
    expect(untouched.removeTeam("team-1")).toBe(false);
    expect(untouched.restoreTeam("team-1")).toBe(true);
  });

  test("undo uses stable team ids across reorder, add, remove and archive", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    session.openQuestion(0, 0);
    expect(session.resolve(true)).toBe(100);
    expect(session.currentTeamId).toBe("team-2");
    expect(session.moveTeam("team-2", "up")).toBe(true);
    expect(session.addTeam("D")?.id).toBe("team-4");
    expect(session.removeTeam("team-4")).toBe(true);
    expect(session.archiveTeam("team-1")).toBe(true);
    expect(session.canUndo()).toBe(true);
    expect(session.undoLastResolution()).toBe(true);
    expect(session.team("team-1")?.score).toBe(0);
    expect(session.answerHistory).toEqual([]);
    expect(session.isAnswered(0, 0)).toBe(false);
    expect(session.canUndo()).toBe(false);
    // The archived undo target could not take the turn; the next active team in order does.
    expect(session.currentTeamId).toBe("team-3");
    expect(session.restoreTeam("team-1")).toBe(true);
    expect(session.currentTeam?.id).toBe("team-3");
  });

  test("finished results stay correct across archive, add, remove and reorder", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B", "C"]);
    session.openQuestion(0, 0);
    session.resolve(true);
    session.finishEarly();
    expect(session.stage).toBe("results");
    expect(session.isFinished()).toBe(true);
    expect(session.adjustTeamScore("team-2", 500)).toBe(true);
    expect(session.adjustTeamScore("team-3", 200)).toBe(true);
    expect(session.archiveTeam("team-1")).toBe(true);
    expect(session.winner?.id).toBe("team-2");
    expect(session.rankedTeams().map((team) => team.id)).toEqual(["team-2", "team-3"]);
    const added = session.addTeam("D");
    expect(added).not.toBeNull();
    expect(session.stage).toBe("results");
    expect(session.isFinished()).toBe(true);
    expect(session.activeTeams).toHaveLength(3);
    expect(session.removeTeam(added?.id ?? "")).toBe(true);
    expect(session.activeTeams).toHaveLength(2);
    expect(session.moveTeam("team-3", "up")).toBe(true);
    expect(session.rankedTeams().map((team) => team.id)).toEqual(["team-2", "team-3"]);
    expect(session.stage).toBe("results");
    const restored = GameSession.fromState(session.toState(0));
    expect(restored?.isFinished()).toBe(true);
    expect(restored?.activeTeams.map((team) => team.id)).toEqual(["team-3", "team-2"]);
    expect(restored?.archivedTeams.map((team) => team.id)).toEqual(["team-1"]);
    expect(restored?.team("team-1")?.score).toBe(100);
  });
});
