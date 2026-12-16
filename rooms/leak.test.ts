import { describe, expect, test } from "bun:test";
import {
  allMediaNames,
  cmdFrame,
  createHarness,
  drive,
  first,
  leakViolations,
  markedQuiz,
  mediaName,
  mediaQuiz,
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

/** `pickMax` = options + 1, so every walk also tries one out-of-range pick. */
function randomCommand(next: () => number, pickMax = 5): Cmd {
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
    () => ({ type: "pick_option", option: Math.floor(next() * pickMax) }) as Cmd,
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
        teamId: ["team-1", "team-2", "missing"][Math.floor(next() * 3)],
        delta: Math.floor(next() * 21) - 10,
      }) as Cmd,
    () =>
      ({
        type: "set_turn",
        teamId: ["team-1", "team-2", "missing"][Math.floor(next() * 3)],
      }) as Cmd,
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

type Access = (h: Harness, deviceId: string, name: string, model: LeakModel) => boolean;
const realAccess: Access = (h, deviceId, name) => h.core.mediaAccess(deviceId, name).ok;

const MEDIA_NAMES = allMediaNames(mediaQuiz());

/**
 * What an audience device may fetch, from the walk's OWN bookkeeping (never from a frame or from
 * `rooms/media.ts`): the open question's text and option images, and a text question's answer image
 * only after an accepted reveal. Notes images are never in the set. Themes 2-3 carry no images.
 */
function expectedPublic(model: LeakModel): Set<string> {
  const out = new Set<string>();
  if (!model.open || model.open.t >= 2) return out;
  const { t, q } = model.open;
  out.add(mediaName("q", t, q));
  if ((t + q) % 2 === 0) {
    if (model.revealed) out.add(mediaName("a", t, q));
  } else for (let i = 0; i < 4; i += 1) out.add(mediaName("o", t, q, i));
  return out;
}

/** Room media rule: an audience device gets exactly `expectedPublic`; a privileged one gets every name. */
function assertMedia(
  h: Harness,
  viewerId: string,
  model: LeakModel,
  access: Access,
  label: string,
): void {
  h.db.exec("DROP TABLE IF EXISTS media_budget"); // the lifetime caps are tested elsewhere
  h.db.exec("DROP TABLE IF EXISTS media_budget_priv");
  const allowed = expectedPublic(model);
  for (const name of MEDIA_NAMES) {
    const got = access(h, viewerId, name, model);
    if (got !== allowed.has(name)) {
      throw new Error(
        `${label}: viewer media ${name} allowed=${String(got)} expected=${String(allowed.has(name))}`,
      );
    }
    if (name.startsWith("c") && got)
      throw new Error(`${label}: notes image ${name} reached the audience`);
    if (!access(h, h.owner.deviceId, name, model))
      throw new Error(`${label}: owner denied ${name}`);
  }
}

function walk(
  seeds: number,
  steps: number,
  tamper?: Tamper,
  media?: Access,
  optionCount = 4,
): { accepted: number; revealed: number } {
  let accepted = 0;
  let revealed = 0;
  for (let seed = 1; seed <= seeds; seed += 1) {
    const next = rng(seed);
    const h = media ? createHarness(mediaQuiz()) : createHarness(markedQuiz(optionCount));
    const v = viewer(h);
    const model: LeakModel = { revealed: false, open: null };
    for (let step = 0; step < steps; step += 1) {
      h.clock.now += 1000;
      const { rev, epoch } = position(h);
      // 10% of the time use a stale rev, to exercise the rejection paths too
      const useRev = next() < 0.1 ? rev + 1 : rev;
      const cmd = randomCommand(next, optionCount + 1);
      const ok =
        first(sendFrame(h.core, h.owner.deviceId, cmdFrame(useRev, epoch, cmd))).t === "ack";
      if (ok) accepted += 1;
      advance(model, cmd, ok);
      if (model.revealed) revealed += 1;
      assertNoLeak(h, v.deviceId, model, `seed ${seed} step ${step}`, tamper);
      if (media) assertMedia(h, v.deviceId, model, media, `seed ${seed} step ${step}`);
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

// The correct INDEX of an open, unrevealed choice question, handed to the audience.
const leakIndex: Tamper = (text, model) => {
  if (!model.open || model.revealed) return text;
  const frame = JSON.parse(text) as { view: Record<string, unknown> };
  frame.view["correctOption"] = 5;
  return JSON.stringify(frame);
};

describe("variable options: the answer never reaches the audience for 2, 3, 5, 6 options and true/false", () => {
  // 2 options is also the true/false shape: a preset, not a type
  test.each([2, 3, 5, 6])(
    "%i options: 6 seeds x 600 commands never leak",
    (n) => {
      const { accepted, revealed } = walk(6, 600, undefined, undefined, n);
      expect(accepted).toBeGreaterThan(600);
      expect(revealed).toBeGreaterThan(100);
    },
    120_000,
  );

  test("planted defect: leaking correctOption before reveal for 6 options turns the walk red", () => {
    expect(() => walk(1, 300, leakIndex, undefined, 6)).toThrow(
      /answer field on an unrevealed view/,
    );
    expect(() => walk(1, 300, undefined, undefined, 6)).not.toThrow();
  });

  test("a 6-option question accepts picks 0-5 and refuses 6; 2 options refuse 2", () => {
    for (const [n, last] of [
      [6, 5],
      [2, 1],
    ] as const) {
      const h = createHarness(markedQuiz(n));
      const odd = { theme: 0, question: 1 }; // (t + q) odd => choice
      expect(drive(h, { type: "select_question", ...odd }).t).toBe("ack");
      expect(drive(h, { type: "pick_option", option: last + 1 }).t).toBe("nack");
      expect(drive(h, { type: "pick_option", option: last }).t).toBe("ack");
    }
  });

  test("every viewer frame for a 6-option question carries all options and no answer index", () => {
    const h = createHarness(markedQuiz(6));
    const v = viewer(h);
    expect(drive(h, { type: "select_question", theme: 0, question: 1 }).t).toBe("ack");
    const snap = h.core.snapshot(v.deviceId);
    expect(snap).toContain("teal 01");
    expect(leakViolations(snap, { revealed: false, open: { t: 0, q: 1 } })).toEqual([]);
    expect(snap).not.toContain('"correct');
  });
});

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

/** Planted defects: each lets one private image through to the audience. */
const earlyAnswer: Access = (h, id, name, model) =>
  realAccess(h, id, name, model) ||
  (model.open !== null && !model.revealed && name === mediaName("a", model.open.t, model.open.q));
const notesToAudience: Access = (h, id, name, model) =>
  realAccess(h, id, name, model) ||
  (model.open !== null && name === mediaName("n", model.open.t, model.open.q));

describe("L2: room media follows the same reveal rule (design 4.6)", () => {
  test("5 seeds x 600 commands: an audience device reads exactly the open question's images, the answer only after reveal, never notes", () => {
    const { accepted, revealed } = walk(5, 600, undefined, realAccess);
    expect(accepted).toBeGreaterThan(600);
    expect(revealed).toBeGreaterThan(100);
  }, 120_000);

  test("planted defect: serving the answer image before reveal turns the media walk red", () => {
    expect(() => walk(1, 300, undefined, earlyAnswer)).toThrow(
      /viewer media .* allowed=true expected=false/,
    );
    // control: the identical walk against the real rule is green
    expect(() => walk(1, 300, undefined, realAccess)).not.toThrow();
  }, 30_000);

  test("planted defect: serving a presenter-notes image to the audience turns the media walk red", () => {
    expect(() => walk(1, 300, undefined, notesToAudience)).toThrow(/viewer media/);
  });
});
