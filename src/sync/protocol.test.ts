import { describe, expect, test } from "bun:test";
import { isSessionView } from "../contracts/sync";
import { GameSession } from "../core/session";
import { createDemoQuiz } from "../core/quiz";
import { createSessionView } from "./protocol";

describe("audience view", () => {
  test("carries appearance, timer and scale fields the projector needs", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.startTimer(60, 1_000);

    const view = createSessionView(
      session,
      1,
      "dark",
      "",
      0.6,
      false,
      "",
      "",
      "",
      null,
      0.72,
      1.5,
      11_000,
    );
    expect(view.timerRunning).toBe(true);
    expect(view.timerDuration).toBe(60);
    expect(view.timerRemaining).toBe(50_000);
    expect(view.timerEndsAt).toBe(61_000);
    expect(view.panelOpacity).toBe(0.72);
    expect(view.presenterScale).toBe(1.5);
    expect(isSessionView(view)).toBe(true);
  });

  test("a waiting autostart timer reaches the projector as not running", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.armTimer(30, 5_000, 1_000);
    const view = createSessionView(
      session,
      1,
      "dark",
      "",
      0.6,
      false,
      "",
      "",
      "",
      null,
      1,
      1,
      2_000,
    );
    expect(view.timerRunning).toBe(false);
    expect(view.timerStartsAt).toBe(6_000);
    expect(view.timerRemaining).toBe(30_000);
    expect(isSessionView(view)).toBe(true);
    expect(isSessionView({ ...view, timerStartsAt: undefined })).toBe(true);
  });

  test("expired timers are no longer running in the audience view", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.startTimer(1, 1_000);
    const view = createSessionView(
      session,
      1,
      "dark",
      "",
      0.6,
      false,
      "",
      "",
      "",
      null,
      0.96,
      1,
      2_500,
    );
    expect(view.timerRunning).toBe(false);
    expect(view.timerRemaining).toBe(0);
  });

  test("paused timers report the frozen remaining time", () => {
    const session = GameSession.create(createDemoQuiz(), ["A", "B"]);
    session.openQuestion(0, 0);
    session.startTimer(30, 1_000);
    session.pauseTimer(11_000);

    const view = createSessionView(
      session,
      1,
      "light",
      "",
      0.6,
      false,
      "",
      "",
      "",
      null,
      0.96,
      1,
      99_000,
    );
    expect(view.timerRunning).toBe(false);
    expect(view.timerEndsAt).toBeNull();
    expect(view.timerRemaining).toBe(20_000);
  });
});
