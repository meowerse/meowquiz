import { describe, expect, test } from "bun:test";
import {
  cmdFrame,
  createHarness,
  first,
  leakViolations,
  position,
  QUESTIONS,
  sendFrame,
  THEMES,
  viewer,
  type Harness,
  type LeakModel,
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

type Cmd = { type: string; theme?: number; question?: number };

function randomCommand(next: () => number): Cmd {
  const pick = <T>(items: (() => T)[]): T =>
    (items[Math.floor(next() * items.length)] as () => T)();
  const select = (): Cmd => ({
    type: "select_question",
    theme: Math.floor(next() * THEMES),
    question: Math.floor(next() * QUESTIONS),
  });
  // select with an autostart puts the room in the "waiting" timer state
  const selectWaiting = (): Cmd =>
    ({
      type: "select_question",
      theme: Math.floor(next() * THEMES),
      question: Math.floor(next() * QUESTIONS),
      autostart: { seconds: 5 + Math.floor(next() * 30), delay: 3 },
    }) as Cmd;
  return pick<Cmd>([
    selectWaiting,
    () => ({
      type: "select_question",
      theme: Math.floor(next() * (THEMES + 1)),
      question: Math.floor(next() * (QUESTIONS + 1)),
    }),
    select,
    select,
    () => ({ type: "reveal_answer" }),
    () => ({ type: "pick_option", option: Math.floor(next() * 5) }) as Cmd,
    () => ({ type: "award_points", correct: next() < 0.5 }) as Cmd,
    () => ({ type: "award_points", correct: next() < 0.5 }) as Cmd,
    () => ({ type: "continue" }),
    () => ({ type: "cancel_question" }),
    () => ({ type: "undo" }),
    () => ({ type: "start_timer", seconds: 1 + Math.floor(next() * 60) }) as Cmd,
    () => ({ type: "pause_timer" }),
    () => ({ type: "resume_timer" }),
    () => ({ type: "reset_timer" }),
    () =>
      ({
        type: "adjust_score",
        team: Math.floor(next() * 3),
        delta: Math.floor(next() * 21) - 10,
      }) as Cmd,
    () => ({ type: "set_turn", team: Math.floor(next() * 3) }) as Cmd,
    () => (next() < 0.02 ? { type: "finish_early" } : { type: "reveal_answer" }),
    () => (next() < 0.05 ? { type: "restart" } : { type: "continue" }),
  ]);
}

/** The walk's own model of what a viewer may know: advanced only by ACCEPTED commands. */
function advance(model: LeakModel, cmd: Cmd, accepted: boolean): void {
  if (!accepted) return;
  switch (cmd.type) {
    case "select_question":
      model.open = { t: cmd.theme ?? 0, q: cmd.question ?? 0 };
      model.revealed = false;
      break;
    case "reveal_answer":
    case "pick_option":
      model.revealed = true;
      break;
    case "award_points":
    case "cancel_question":
    case "undo":
    case "restart":
    case "finish_early":
      model.open = null;
      model.revealed = false;
      break;
    default:
  }
}

type Tamper = (text: string, model: LeakModel) => string;

function assertNoLeak(
  h: Harness,
  viewerId: string,
  model: LeakModel,
  label: string,
  tamper?: Tamper,
): void {
  // viewerState() and snapshot() throw on a strict-schema failure: a missing frame is RED, not green.
  const frames = [h.core.viewerState(), h.core.snapshot(viewerId)];
  for (const raw of frames) {
    const text = tamper ? tamper(raw, model) : raw;
    const violations = leakViolations(text, model);
    if (violations.length > 0)
      throw new Error(`${label}: ${violations.join("; ")}\n${text.slice(0, 400)}`);
  }
}

function walk(
  seeds: number,
  steps: number,
  tamper?: Tamper,
): { accepted: number; revealed: number } {
  let accepted = 0;
  let revealed = 0;
  for (let seed = 1; seed <= seeds; seed += 1) {
    const next = rng(seed);
    const h = createHarness();
    const v = viewer(h);
    const model: LeakModel = { revealed: false, open: null };
    for (let step = 0; step < steps; step += 1) {
      h.clock.now += 1000;
      const { rev, epoch } = position(h);
      // 10% of the time use a stale rev, to exercise the rejection paths too
      const useRev = next() < 0.1 ? rev + 1 : rev;
      const cmd = randomCommand(next);
      const ok =
        first(sendFrame(h.core, h.owner.deviceId, cmdFrame(useRev, epoch, cmd))).t === "ack";
      if (ok) accepted += 1;
      advance(model, cmd, ok);
      if (model.revealed) revealed += 1;
      assertNoLeak(h, v.deviceId, model, `seed ${seed} step ${step}`, tamper);
    }
  }
  return { accepted, revealed };
}

// Mimics session.reveal being set by select_question: reveal:true plus a plausible answerText.
const early: Tamper = (text, model) => {
  if (!model.open || model.revealed) return text;
  const frame = JSON.parse(text) as { view: Record<string, unknown> };
  frame.view["reveal"] = true;
  frame.view["answerText"] = `ANS_${model.open.t}_${model.open.q}_x9`;
  frame.view["correctOption"] = null;
  return JSON.stringify(frame);
};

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
    // a frame that claims reveal:true is schema-legal, but the model says nothing was revealed
    expect(
      leakViolations(JSON.stringify(revealed), { revealed: false, open: { t: 0, q: 0 } }).length,
    ).toBeGreaterThan(0);
  });

  test("20 seeds x 2000 random legal and illegal commands never leak", () => {
    const { accepted, revealed } = walk(20, 2000);
    // the walk must actually have reached the interesting states, or it proves nothing
    expect(accepted).toBeGreaterThan(5000);
    expect(revealed).toBeGreaterThan(500);
  }, 120_000);

  test("M1 planted defect: a schema-legal frame that reveals early turns the walk red", () => {
    expect(() => walk(1, 300, early)).toThrow(/walk says false|outside its revealed question/);
    // control: the identical walk without the defect is green
    expect(() => walk(1, 300)).not.toThrow();
  });
});
