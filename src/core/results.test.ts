import { expect, test } from "bun:test";
import { buildSnapshot, parseSnapshot, summarize } from "./results";
import { arenaDefaults } from "./arena";
const empty = buildSnapshot({
  snapshotId: "0".repeat(32),
  createdAt: 10,
  endedAt: 10,
  startedAt: null,
  endReason: "host",
  settings: arenaDefaults("competition"),
  quiz: { title: "Quiz", quiz_rev: "rev", questions: [] },
  participants: [],
  skipped: [],
  answers: {},
  adjustments: [],
});
test("empty game and strict JSON import", () => {
  expect(summarize(empty)).toMatchObject({
    meanAccuracy: null,
    medianPoints: null,
    hardest: [],
    participants: [],
    questions: [],
  });
  expect(parseSnapshot(JSON.stringify(empty))).toEqual(empty);
  expect(() => parseSnapshot(JSON.stringify({ ...empty, version: 2 }))).toThrow();
  expect(() => parseSnapshot(" ".repeat(2000001))).toThrow();
});
test("scoring presets round-trip in snapshots and legacy results default to Competition", () => {
  const assessment = buildSnapshot({
    ...empty,
    settings: arenaDefaults("assessment"),
  });
  expect(parseSnapshot(JSON.stringify(assessment))).toEqual(assessment);
  expect(summarize(parseSnapshot(JSON.stringify(assessment))).preset).toBe("assessment");
  const legacy = JSON.parse(JSON.stringify(assessment)) as {
    settings: Partial<typeof assessment.settings>;
  };
  delete legacy.settings.preset;
  const parsed = parseSnapshot(JSON.stringify(legacy));
  expect(parsed.settings.preset).toBe("competition");
  expect(summarize(parsed).preset).toBe("competition");
});

test("late joins, departures, polls, skips, ties, timing and hardest order", () => {
  const snapshot = buildSnapshot({
    ...empty,
    startedAt: 0,
    quiz: {
      ...empty.quiz,
      questions: ["q000", "q001", "q002", "q003"].map((qKey) => ({
        qKey,
        type: "choice",
        text: qKey,
        options: ["A", "B"],
        correctIndex: 0,
        base: 1000,
      })),
    },
    participants: ["Alex", "Ben", "Cal"].map((nick, i) => ({
      nick,
      genNick: nick,
      pid: nick,
      firstQ: i === 2 ? 1 : 0,
      kicked: i === 1,
      leftQ: i === 1 ? 1 : null,
      points: i === 2 ? 0 : 1000,
    })),
    answers: {
      q000: { Alex: [0, 1000, 1000, true], Ben: [1, 1500, 0, false] },
      q001: { Alex: [1, 1200, 0, false], Cal: [0, 1800, 1000, true] },
    },
    skipped: ["q002"],
    adjustments: [
      { pid: "Ben", delta: 1000, at: 1 },
      { pid: "Cal", delta: -1000, at: 2 },
    ],
  });
  const stats = summarize({
    ...snapshot,
    quiz: {
      ...snapshot.quiz,
      questions: [...snapshot.quiz.questions, { type: "poll", qKey: "q004" }],
    },
  });
  expect(stats.questions).toHaveLength(3);
  expect(stats.hardest.map((q) => q.qKey)).toEqual(["q003", "q001", "q000"]);
  expect(stats.participants.map((p) => p.rank)).toEqual([1, 1, 3]);
  expect(stats.participants[0]).toMatchObject({
    asked: 3,
    correct: 1,
    incorrect: 1,
    unanswered: 1,
    avgSeconds: 1.1,
    accuracy: 1 / 3,
  });
  expect(stats.participants[1]).toMatchObject({ asked: 1, accuracy: 0 });
  expect(stats.participants[2]).toMatchObject({ asked: 2, accuracy: 0.5 });
  expect(stats.questions[0]).toMatchObject({ present: 2, distribution: [1, 1], correctRate: 0.5 });
  expect(stats.questions[2]).toMatchObject({
    present: 2,
    distribution: [0, 0],
    unanswered: 2,
    correctRate: 0,
  });
  expect(stats.medianPoints).toBe(1000);
});
