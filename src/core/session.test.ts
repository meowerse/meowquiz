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
    expect(session.adjustTeamScore(0, 500)).toBe(true);
    expect(teamAt(session, 0).score).toBe(500);
    expect(session.adjustTeamScore(0, -200)).toBe(true);
    expect(teamAt(session, 0).score).toBe(300);
    expect(session.adjustTeamScore(9, 100)).toBe(false);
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
    expect(session.setCurrentTeam(1)).toBe(true);
    expect(session.currentTeam?.name).toBe("B");
    expect(session.setCurrentTeam(-1)).toBe(false);
    expect(session.setCurrentTeam(9)).toBe(false);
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
});
