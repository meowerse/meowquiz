import { test, expect } from "bun:test";
import { ArenaRound, arenaDefaults } from "./arena";
import {
  playerFrameSchema,
  resultsSchema,
  settingsSchema,
  type ArenaSettings,
} from "../contracts/arena";
import type { Quiz } from "../contracts/quiz";
import { summarize } from "./results";
const quiz: Quiz = {
  id: "id",
  version: "1",
  title: "Quiz",
  schema: 2,
  themes: [
    {
      name: "Theme",
      questions: [
        {
          type: "choice",
          text: "First",
          options: ["True", "False"],
          correctIndex: 1,
          notes: "SECRET",
          extra: { hidden: "SECRET" },
        },
        {
          type: "choice",
          text: "Future",
          options: ["Later A", "Later B", "Later C"],
          correctIndex: 0,
        },
      ],
    },
  ],
};
const snapshotId = "a".repeat(32);
function create(overrides: Partial<ArenaSettings> = {}) {
  return ArenaRound.create(
    quiz,
    "revision",
    { ...arenaDefaults("competition"), timerDuration: 1, readMs: 100, ...overrides },
    new Uint8Array(32),
  );
}
test("strict frames, unsupported quizzes and illegal transitions", async () => {
  expect(
    playerFrameSchema.safeParse({ t: "answer", id: "a", q: "q000", r: 1, points: 10 }).success,
  ).toBeFalse();
  expect(playerFrameSchema.safeParse({ t: "cmd", id: "a" }).success).toBeFalse();
  const bad = structuredClone(quiz);
  const theme = bad.themes[0];
  if (!theme) throw new Error("fixture");
  theme.questions[0] = { type: "text", text: "Prompt", answer: "answer" };
  await expect(
    ArenaRound.create(bad, "r", arenaDefaults("competition"), new Uint8Array(16)),
  ).rejects.toThrow();
  const game = await create();
  expect(await game.join("constructor", 0)).toEqual({ reason: "denied" });
  expect(game.command({ t: "arena_start", id: "x" }, 0)).toBe("phase");
  expect(game.command({ t: "arena_next", id: "y" }, 0)).toBe("phase");
  expect(game.command({ t: "adjust_player", id: "z", pid: "a", delta: NaN }, 0)).toBe("invalid");
  expect(() => game.snapshot(snapshotId, 0)).toThrow();
});
test("whole game projector and three reconnect views, answer replay and immutable reveal", async () => {
  const game = await create();
  const ids = ["p1", "p2", "p3"];
  for (const id of ids) await game.join(id, 0);
  function walk(now: number) {
    const frames = [game.projector(now), ...ids.map((id) => game.reconnect(id, now))];
    for (const view of frames) {
      if (!view) throw new Error("missing frame");
      const json = JSON.stringify(view);
      expect(json).not.toMatch(/SECRET|seed|order|genNick|pid/);
      if (now < 300) expect(json).not.toMatch(/Future|Later/);
      if (["read", "open", "lobby"].includes(view.phase))
        expect(json).not.toMatch(/correct|distribution|points|leaders/);
      if (view.phase === "read") expect(view.question?.options).toBeUndefined();
    }
    return game.projector(now);
  }
  expect(walk(0).lobby).toHaveLength(3);
  expect(game.command({ t: "arena_start", id: "s" }, 0)).toBeTrue();
  expect(walk(1).phase).toBe("read");
  expect(game.answer("p1", "q000", 1, 99)).toEqual({ reason: "early" });
  expect(game.rename("p1", "x", "John", 99)).toMatchObject({ reason: "busy" });
  const options = walk(100).question?.options ?? [];
  const display = options.indexOf("False");
  expect(game.reconnect("p1", 100)?.question?.options).toEqual(options);
  expect(game.answer("p1", "q000", 2, 100)).toEqual({ reason: "invalid" });
  expect(game.answer("p1", "q000", display, 100)).toEqual({ stored: true });
  expect(game.answer("p2", "q000", 1 - display, 110)).toEqual({ stored: true });
  expect(game.answer("p1", "q000", 1 - display, 120)).toEqual({ stored: true });
  expect(game.reconnect("p1", 121)?.me).toMatchObject({ answer: display, stored: true });
  expect(game.hostProgress(121)).toEqual({ answered: 2, total: 3, ids: ["p1", "p2"] });
  expect(walk(130).question?.answered).toBe(2);
  expect(game.command({ t: "arena_reveal", id: "r" }, 150)).toBeTrue();
  expect(game.answer("p3", "q000", 1, 160)).toEqual({ reason: "late" });
  expect(walk(160).question).toMatchObject({ correctIndex: display, distribution: [1, 1] });
  expect(game.command({ t: "arena_next", id: "n" }, 200)).toBeTrue();
  expect(game.command({ t: "arena_next", id: "n" }, 201)).toBeTrue();
  expect(walk(210).phase).toBe("leaderboard");
  game.command({ t: "arena_next", id: "n2" }, 300);
  expect(walk(300).question?.text).toBe("Future");
  expect(game.answer("p1", "q000", display, 400)).toEqual({ reason: "stale" });
  expect(walk(400).question?.options).toHaveLength(3);
  expect(walk(1901).phase).toBe("reveal");
  game.command({ t: "arena_next", id: "n3" }, 2000);
  game.command({ t: "arena_next", id: "n4" }, 2100);
  const final = walk(2100);
  expect(final.phase).toBe("results");
  expect(final.question).toBeUndefined();
  expect(final.leaders?.map((p) => p.rank)).toEqual([1, 2, 2]);
  const snapshot = game.snapshot(snapshotId, 2100);
  expect(snapshot.answers.q000?.p1).toEqual([1, 0, 1000, true]);
  expect(JSON.stringify(snapshot)).not.toMatch(/SECRET|token|seed|notes|order/);
  snapshot.participants.length = 0;
  expect(game.snapshot("b".repeat(32), 2200).participants).toHaveLength(3);
  expect(resultsSchema.safeParse({ ...snapshot, token: "secret" }).success).toBeFalse();
});
test("rename limits, host locks and resets, kick, hidden names, replay", async () => {
  const game = await create({ hideNames: true });
  const original = await game.join("a", 0);
  await game.join("b", 0);
  expect(game.rename("a", "bad", "[[img:x]]", 0)).toMatchObject({ reason: "charset" });
  expect(game.rename("a", "a", "Kot", 0)).toMatchObject({ nick: "Kot" });
  expect(game.rename("b", "b", "Кот", 0)).toMatchObject({ nick: "Кот 2" });
  expect(game.rename("a", "a", "Bob", 0)).toMatchObject({ nick: "Kot" });
  game.rename("a", "b", "Alex", 0);
  game.rename("a", "c", "Sam", 0);
  expect(game.rename("a", "d", "Tom", 0)).toMatchObject({ reason: "limit" });
  expect(game.projector(0).lobby).toBeUndefined();
  game.command({ t: "names_lock", id: "l", locked: true }, 0);
  expect(game.rename("b", "r", "Bob", 0)).toMatchObject({ reason: "locked" });
  game.command({ t: "names_lock", id: "u", locked: false }, 0);
  game.command({ t: "player_reset_name", id: "m", pid: "b" }, 0);
  expect(game.rename("b", "rr", "Bob", 0)).toMatchObject({ reason: "locked" });
  expect(game.command({ t: "player_rename", id: "h", pid: "b", nick: "Teacher" }, 0)).toBe(
    "reserved",
  );
  game.command({ t: "names_reset_all", id: "all" }, 0);
  expect(await game.join("a", 0)).toEqual(original);
  game.command({ t: "join_lock", id: "j", locked: true }, 0);
  expect(await game.join("c", 0)).toEqual({ reason: "locked" });
  game.command({ t: "player_kick", id: "k", pid: "a" }, 0);
  expect(game.reconnect("a", 0)).toBeNull();
  expect(await game.join("a", 0)).toEqual({ reason: "denied" });
  game.command({ t: "arena_end", id: "e" }, 0);
  expect(JSON.stringify(game.projector(0))).not.toContain("nick");
});
test("server grace, assessment suppression, late join, skips, adjustments and expiry", async () => {
  const game = await create({ ...arenaDefaults("assessment"), timerDuration: 1, readMs: 0 });
  for (const pid of ["a", "b"]) await game.join(pid, 0);
  game.command({ t: "arena_start", id: "s" }, 0);
  await game.join("late", 1);
  expect(game.reconnect("late", 2)?.me?.eligible).toBeFalse();
  expect(game.reconnect("a", 2)?.me?.eligible).toBeTrue();
  expect(game.answer("late", "q000", 0, 2)).toEqual({ reason: "denied" });
  expect(game.projector(2).question).toMatchObject({ letters: false, options: ["True", "False"] });
  const r = game.reconnect("a", 2)?.question?.options?.indexOf("False");
  expect(game.answer("a", "q000", r, 1500)).toEqual({ stored: true });
  expect(game.answer("b", "q000", 0, 1501)).toEqual({ reason: "late" });
  expect(JSON.stringify(game.reconnect("a", 1502))).not.toMatch(
    /correct|distribution|rank|score|points/i,
  );
  game.command({ t: "arena_next", id: "n" }, 1600);
  const adjust = { t: "adjust_player", pid: "a", id: "adj", delta: -10 };
  game.command(adjust, 1601);
  game.command(adjust, 1602);
  game.answer("a", "q001", 0, 1603);
  game.command({ t: "arena_skip", id: "skip" }, 1700);
  const snapshot = game.snapshot(snapshotId, 1701);
  expect(snapshot.skipped).toEqual(["q001"]);
  expect(snapshot.answers.q001).toBeUndefined();
  expect(snapshot.adjustments).toHaveLength(1);
  const stats = summarize(snapshot);
  expect(stats.participants[0]).toMatchObject({ points: 990, correct: 1, asked: 1, accuracy: 1 });
  expect(stats.participants.find((p) => p.pid === "late")?.accuracy).toBeNull();
  expect(game.reconnect("a", 1800)?.me).toMatchObject({ score: 990, rank: 1, accuracy: 1 });
  expect(game.projector(1800).leaders).toBeUndefined();
  for (const reason of ["idle", "hard", "close"] as const) {
    const round = await create();
    await round.join("a", 0);
    round.command({ t: "arena_start", id: "s" }, 0);
    round.expire(reason, 1);
    expect(round.snapshot(snapshotId, 2)).toMatchObject({ endReason: reason, skipped: ["q000"] });
  }
});

test("scoring presets validate, default legacy settings to Competition and stay immutable", async () => {
  const legacy = { ...arenaDefaults("competition") } as Partial<ArenaSettings>;
  delete legacy.preset;
  expect(settingsSchema.parse(legacy).preset).toBe("competition");
  expect(
    settingsSchema.safeParse({ ...arenaDefaults("competition"), preset: "exam" }).success,
  ).toBe(false);
  expect(settingsSchema.safeParse({ ...arenaDefaults("assessment"), speed: true }).success).toBe(
    false,
  );
  expect(settingsSchema.safeParse({ ...arenaDefaults("competition"), extra: true }).success).toBe(
    false,
  );
  await expect(
    ArenaRound.create(
      quiz,
      "revision",
      { ...arenaDefaults("assessment"), speed: true },
      new Uint8Array(32),
    ),
  ).rejects.toThrow();

  const restoredLegacy = await ArenaRound.create(
    quiz,
    "revision",
    legacy as ArenaSettings,
    new Uint8Array(32),
  );
  expect(restoredLegacy.projector(0).preset).toBe("competition");
  await restoredLegacy.join("a", 0);
  restoredLegacy.command({ t: "arena_start", id: "s" }, 0);
  expect(
    restoredLegacy.command(
      { t: "set_preset", id: "p", preset: "assessment" } as unknown as Parameters<
        ArenaRound["command"]
      >[0],
      1,
    ),
  ).toBe("invalid");
  expect(restoredLegacy.command({ t: "names_lock", id: "l", locked: true }, 1)).toBeTrue();
  restoredLegacy.command({ t: "arena_end", id: "e" }, 2);
  const snapshot = restoredLegacy.snapshot(snapshotId, 3);
  expect(snapshot.settings.preset).toBe("competition");
  const view = JSON.parse(JSON.stringify(restoredLegacy.projector(3)));
  expect(view.preset).toBe("competition");

  const source = await create();
  await source.join("a", 0);
  const legacyState = JSON.parse(JSON.stringify(source.checkpoint())) as Omit<
    ReturnType<ArenaRound["checkpoint"]>,
    "settings"
  > & { settings: Partial<ArenaSettings> };
  delete legacyState.settings.preset;
  legacyState.settings.speed = true;
  const restored = (await create(arenaDefaults("assessment"))).restore(
    legacyState as unknown as ReturnType<ArenaRound["checkpoint"]>,
    [],
  );
  expect(restored.checkpoint().settings).toMatchObject({
    preset: "competition",
    speed: true,
  });

  const assessment = await create({ ...arenaDefaults("assessment"), readMs: 0 });
  await assessment.join("p", 0);
  expect(assessment.projector(0).preset).toBe("assessment");
  expect(JSON.parse(JSON.stringify(assessment.reconnect("p", 0) ?? {}))).toMatchObject({
    preset: "assessment",
  });
});

test("concurrent individual admissions recheck the cap and lock after shuffle", async () => {
  const game = await create(arenaDefaults("assessment"));
  const replies = await Promise.all(Array.from({ length: 51 }, (_, i) => game.join("p" + i, 0)));
  expect(replies.filter((r) => "nick" in r)).toHaveLength(50);
  expect(replies.filter((r) => "reason" in r)).toEqual([{ reason: "full" }]);
  const second = await create(arenaDefaults("assessment"));
  const pending = second.join("p", 0);
  second.command({ t: "join_lock", id: "lock", locked: true }, 0);
  expect(await pending).toEqual({ reason: "locked" });
});
test("end during submission grades once and preserves kicked player's earlier presence", async () => {
  const game = await create({ readMs: 0 });
  await game.join("a", 0);
  await game.join("b", 0);
  game.command({ t: "arena_start", id: "s" }, 0);
  const display = game.reconnect("a", 0)?.question?.options?.indexOf("False");
  game.answer("a", "q000", display, 500);
  game.command({ t: "player_kick", pid: "a", id: "kick" }, 550);
  expect(game.answer("a", "q000", display, 551)).toEqual({ reason: "denied" });
  game.command({ t: "arena_end", id: "end" }, 600);
  game.expire("hard", 700);
  const snapshot = game.snapshot(snapshotId, 700);
  expect(snapshot.endReason).toBe("host");
  expect(snapshot.answers.q000?.a).toEqual([1, 500, 750, true]);
  expect(summarize(snapshot).questions[0]?.present).toBe(2);
  expect(game.projector(700).leaders).toHaveLength(1);
  expect(
    resultsSchema.safeParse({ ...snapshot, answers: { q000: { a: [5, 500, 750, true] } } }).success,
  ).toBeFalse();
});
