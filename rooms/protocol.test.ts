import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import type { GameCommand } from "../src/core/commands";
import type { AudienceQuiz, SessionView } from "../src/contracts/session";
import { createDemoQuiz } from "../src/core/quiz";
import { GameSession } from "../src/core/session";
import { createSessionView } from "../src/sync/protocol";
import {
  audienceQuizSchema,
  clientFrameSchema,
  createRoomSchema,
  FEATURES,
  gameCommandSchema,
  publicViewSchema,
  viewerFrameSchema,
  type PublicView,
} from "./protocol";

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// Compile-time: the Zod command schema and the TS command union describe the same type, and the
// public view is the distributive Omit of SessionView. `tsc` fails here if either drifts.
const commandsMatch: Equal<z.infer<typeof gameCommandSchema>, GameCommand> = true;
const viewMatches: Equal<z.infer<typeof publicViewSchema>, PublicView> = true;
const audienceMatches: Equal<z.infer<typeof audienceQuizSchema>, AudienceQuiz> = true;
// A plain Omit collapses the reveal union and would let `answerText` vanish from the type.
type Collapsed = Omit<SessionView, "quiz" | "seq">;
const collapsed: Equal<Collapsed, PublicView> = false;

function publicView(reveal: boolean): Record<string, unknown> {
  const session = GameSession.create(createDemoQuiz(), ["A", "B"], "s");
  session.openQuestion(0, 0);
  if (reveal) session.revealAnswer();
  const {
    quiz: _quiz,
    seq: _seq,
    language: _language,
    ...rest
  } = createSessionView(session, 0, "dark") as unknown as Record<string, unknown>;
  return rest;
}

describe("wire protocol", () => {
  test("schema/type equivalence is checked at compile time", () => {
    expect([commandsMatch, viewMatches, audienceMatches, collapsed]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  test("the strict viewer schema accepts a real view and rejects every smuggled key", () => {
    expect(publicViewSchema.safeParse(publicView(false)).success).toBe(true);
    expect(publicViewSchema.safeParse(publicView(true)).success).toBe(true);
    for (const key of ["answer", "notes", "correctIndex", "priv", "token"]) {
      expect(publicViewSchema.safeParse({ ...publicView(false), [key]: "x" }).success).toBe(false);
    }
    // answerText only exists on the revealed variant
    expect(publicViewSchema.safeParse({ ...publicView(false), answerText: "x" }).success).toBe(
      false,
    );
    // a viewer frame never carries priv or operator
    const frame = { t: "state", rev: 1, serverNow: 1, view: publicView(false) };
    expect(viewerFrameSchema.safeParse(frame).success).toBe(true);
    expect(viewerFrameSchema.safeParse({ ...frame, priv: {} }).success).toBe(false);
    expect(viewerFrameSchema.safeParse({ t: "operator", epoch: 1, deviceId: null }).success).toBe(
      false,
    );
  });

  test("client frames are strict and validated", () => {
    const id = crypto.randomUUID();
    const ok = { t: "cmd", id, rev: 0, epoch: 1, c: { type: "reveal_answer" } };
    expect(clientFrameSchema.safeParse(ok).success).toBe(true);
    expect(clientFrameSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(clientFrameSchema.safeParse({ ...ok, id: "nope" }).success).toBe(false);
    expect(
      clientFrameSchema.safeParse({ ...ok, c: { type: "start_timer", seconds: 301 } }).success,
    ).toBe(false);
    expect(
      clientFrameSchema.safeParse({
        ...ok,
        c: { type: "adjust_score", teamId: "team-1", delta: 10001 },
      }).success,
    ).toBe(false);
    expect(clientFrameSchema.safeParse({ t: "resume", rev: -1 }).success).toBe(false);
    expect(clientFrameSchema.safeParse({ t: "nope" }).success).toBe(false);
    const bad = {
      type: "set_appearance",
      appearance: {
        themeMode: "dark",
        backgroundDim: 0.5,
        backgroundColor: "url(x)",
        accentColor: "",
        focusColor: "",
        panelOpacity: 1,
        presenterScale: 1,
        reducedMotion: false,
      },
    };
    expect(clientFrameSchema.safeParse({ ...ok, c: bad }).success).toBe(false);
  });
});

const ok = (c: unknown): boolean => gameCommandSchema.safeParse(c).success;

const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `T${i}`);

describe("team count bounds", () => {
  test("create accepts 12 teams and rejects 13", () => {
    expect(createRoomSchema.safeParse({ quiz: {}, teams: names(12) }).success).toBe(true);
    expect(createRoomSchema.safeParse({ quiz: {}, teams: names(13) }).success).toBe(false);
  });
});

describe("verdict auto-return on the wire", () => {
  test("commands stay strict: only the real delays, no extra keys", () => {
    expect(ok({ type: "award_points", correct: true, autoReturn: 5 })).toBe(true);
    expect(ok({ type: "award_points", correct: true })).toBe(true);
    expect(ok({ type: "hold_verdict" })).toBe(true);
    expect(ok({ type: "award_points", correct: true, autoReturn: 4 })).toBe(false);
    expect(ok({ type: "award_points", correct: true, autoReturn: 0 })).toBe(false);
    expect(ok({ type: "hold_verdict", extra: 1 })).toBe(false);
  });

  test("the viewer verdict is strict: both countdown fields are required, nothing else", () => {
    const verdict = { correct: true, awarded: 100, teamName: "A", returnAt: 1, returnMs: 5000 };
    const view = { ...publicView(false), stage: "verdict", verdict };
    expect(publicViewSchema.safeParse(view).success).toBe(true);
    const { returnMs: _gone, ...partial } = verdict;
    expect(publicViewSchema.safeParse({ ...view, verdict: partial }).success).toBe(false);
    expect(
      publicViewSchema.safeParse({ ...view, verdict: { ...verdict, hint: "x" } }).success,
    ).toBe(false);
  });
});

describe("dynamic team commands and views", () => {
  test("only negotiated capabilities are announced (team management deploys in lockstep)", () => {
    expect([...FEATURES]).toEqual(["verdict_return"]);
    expect(FEATURES).not.toContain("team_management");
  });

  test("team commands validate ids, names, colors and directions strictly", () => {
    for (const c of [
      { type: "add_team" },
      { type: "add_team", name: "C" },
      { type: "rename_team", teamId: "team-1", name: "New" },
      { type: "set_team_color", teamId: "team-1", colorIndex: 11 },
      { type: "move_team", teamId: "team-1", direction: "up" },
      { type: "remove_team", teamId: "team-1" },
      { type: "archive_team", teamId: "team-1" },
      { type: "restore_team", teamId: "team-1" },
      { type: "adjust_score", teamId: "team-1", delta: 100 },
      { type: "set_turn", teamId: "team-1" },
    ]) {
      expect(ok(c)).toBe(true);
    }
    for (const c of [
      { type: "add_team", name: "x".repeat(81) },
      { type: "rename_team", teamId: "", name: "New" },
      { type: "rename_team", teamId: "team-1", name: "x".repeat(81) },
      { type: "set_team_color", teamId: "team-1", colorIndex: 12 },
      { type: "set_team_color", teamId: "team-1", colorIndex: -1 },
      { type: "move_team", teamId: "team-1", direction: "left" },
      { type: "remove_team", teamId: "" },
      { type: "adjust_score", team: 0, delta: 100 },
      { type: "set_turn", team: 0 },
    ]) {
      expect(ok(c)).toBe(false);
    }
  });

  test("public views carry stable team ids and currentTeamId, never archived teams", () => {
    const view = publicView(false) as Record<string, unknown>;
    expect(view["currentTeamId"]).toBe("team-1");
    expect(view["teams"]).toEqual([
      { id: "team-1", name: "A", score: 0, colorIndex: 0 },
      { id: "team-2", name: "B", score: 0, colorIndex: 1 },
    ]);
    expect("currentTeamIndex" in view).toBe(false);
    expect(publicViewSchema.safeParse({ ...view, currentTeamIndex: 0 }).success).toBe(false);
    const teams = (view["teams"] as Record<string, unknown>[]).map((team) => ({ ...team }));
    delete teams[0]?.["id"];
    expect(publicViewSchema.safeParse({ ...view, teams }).success).toBe(false);
    expect(
      publicViewSchema.safeParse({ ...view, teams: [{ ...teams[0], archived: true }] }).success,
    ).toBe(false);
  });
});
