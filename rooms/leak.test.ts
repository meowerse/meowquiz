import { describe, expect, test } from "bun:test";
import {
  createHarness,
  first,
  leakViolations,
  position,
  sendFrame,
  cmdFrame,
  THEMES,
  QUESTIONS,
  viewer,
  type Harness,
} from "./test-fixtures";

/** mulberry32: small seeded PRNG, so a failing seed replays exactly. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCommand(next: () => number): unknown {
  const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)] as T;
  return pick([
    () => ({
      type: "select_question",
      theme: Math.floor(next() * (THEMES + 1)),
      question: Math.floor(next() * (QUESTIONS + 1)),
    }),
    () => ({
      type: "select_question",
      theme: Math.floor(next() * THEMES),
      question: Math.floor(next() * QUESTIONS),
    }),
    () => ({
      type: "select_question",
      theme: Math.floor(next() * THEMES),
      question: Math.floor(next() * QUESTIONS),
    }),
    () => ({ type: "reveal_answer" }),
    () => ({ type: "pick_option", option: Math.floor(next() * 5) }),
    () => ({ type: "award_points", correct: next() < 0.5 }),
    () => ({ type: "award_points", correct: next() < 0.5 }),
    () => ({ type: "continue" }),
    () => ({ type: "cancel_question" }),
    () => ({ type: "undo" }),
    () => ({ type: "start_timer", seconds: 1 + Math.floor(next() * 60) }),
    () => ({ type: "pause_timer" }),
    () => ({ type: "resume_timer" }),
    () => ({ type: "reset_timer" }),
    () => ({
      type: "adjust_score",
      team: Math.floor(next() * 3),
      delta: Math.floor(next() * 21) - 10,
    }),
    () => ({ type: "set_turn", team: Math.floor(next() * 3) }),
    () => (next() < 0.02 ? { type: "finish_early" } : { type: "reveal_answer" }),
    () => (next() < 0.05 ? { type: "restart" } : { type: "continue" }),
  ])();
}

function assertNoLeak(h: Harness, viewerId: string, label: string): void {
  // viewerState() and snapshot() throw on a strict-schema failure: a missing frame is RED, not green.
  const frames = [h.core.viewerState(), h.core.snapshot(viewerId)];
  for (const text of frames) {
    const violations = leakViolations(text);
    if (violations.length > 0)
      throw new Error(`${label}: ${violations.join("; ")}\n${text.slice(0, 400)}`);
  }
}

describe("L1: property walk over the room core (scenario 18)", () => {
  test("the checker itself catches planted leaks", () => {
    const base = {
      t: "state",
      rev: 1,
      view: { reveal: false, open: { themeIndex: 0, questionIndex: 0 } },
    };
    const leaks = [
      { ...base, view: { ...base.view, answerText: "ANS_0_0_x9" } },
      { ...base, view: { ...base.view, correctOption: 1 } },
      { ...base, extra: "NOTE_0_0_x9" },
      { ...base, quiz: { answer: "x" } },
      { ...base, priv: {} },
      {
        ...base,
        view: { reveal: true, open: { themeIndex: 1, questionIndex: 1 }, answerText: "ANS_0_0_x9" },
      },
    ];
    for (const leak of leaks)
      expect(leakViolations(JSON.stringify(leak)).length).toBeGreaterThan(0);
    const revealed = {
      t: "state",
      view: {
        reveal: true,
        open: { themeIndex: 0, questionIndex: 0 },
        answerText: "ANS_0_0_x9",
        correctOption: null,
      },
    };
    expect(leakViolations(JSON.stringify(revealed))).toEqual([]);
  });

  test("20 seeds x 2000 random legal and illegal commands never leak", () => {
    let accepted = 0;
    let revealedSteps = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      const next = rng(seed);
      const h = createHarness();
      const v = viewer(h);
      for (let step = 0; step < 2000; step += 1) {
        h.clock.now += 1000;
        const { rev, epoch } = position(h);
        // 10% of the time use a stale rev, to exercise the rejection paths too
        const useRev = next() < 0.1 ? rev + 1 : rev;
        const out = sendFrame(
          h.core,
          h.owner.deviceId,
          cmdFrame(useRev, epoch, randomCommand(next)),
        );
        if (first(out).t === "ack") accepted += 1;
        assertNoLeak(h, v.deviceId, `seed ${seed} step ${step}`);
        const view = (JSON.parse(h.core.viewerState()) as { view: { reveal: boolean } }).view;
        if (view.reveal) revealedSteps += 1;
      }
    }
    // the walk must actually have reached the interesting states, or it proves nothing
    expect(accepted).toBeGreaterThan(5000);
    expect(revealedSteps).toBeGreaterThan(500);
  }, 120_000);
});
