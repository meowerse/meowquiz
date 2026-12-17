import { Database } from "bun:sqlite";
import type { QuizWire } from "../src/contracts/quiz";
import { RoomCore, type Outcome } from "./room-core";
import { FakePresence, testEnv, type Clock } from "./test-sql";

export const THEMES = 4;
export const QUESTIONS = 5;

/** Every text answer carries ANS_t_q_x9, every note NOTE_t_q_x9; choice options carry no marker. */
const COLOURS = ["red", "green", "blue", "gold", "pink", "teal"];

/** `optionCount` options per choice question (2..6); the correct index varies per question. */
export function markedQuiz(optionCount = 4): QuizWire {
  return {
    schema: 2,
    title: "Leak quiz",
    version: "1.0.0",
    themes: Array.from({ length: THEMES }, (_unused, t) => ({
      name: `Theme ${t}`,
      questions: Array.from({ length: QUESTIONS }, (_unused2, q) =>
        (t + q) % 2 === 0
          ? {
              type: "text" as const,
              text: `Question ${t}/${q}?`,
              answer: `ANS_${t}_${q}_x9`,
              notes: `NOTE_${t}_${q}_x9`,
            }
          : {
              type: "choice" as const,
              text: `Pick ${t}/${q}`,
              options: COLOURS.slice(0, optionCount).map((colour) => `${colour} ${t}${q}`),
              correct: (t * 7 + q) % optionCount,
              notes: `NOTE_${t}_${q}_x9`,
            },
      ),
    })),
  };
}

/** Library media names that never collide: kind (a=question, b=answer, c=notes, d=option) + t/q/i digits. */
export type MediaKind = "q" | "a" | "n" | "o";
const KIND_HEX = { q: "a", a: "b", n: "c", o: "d" } as const;
export const mediaName = (kind: MediaKind, t: number, q: number, i = 0): string =>
  `${KIND_HEX[kind]}${t}${q}${i}`.padEnd(24, "0") + ".webp";
const img = (name: string): string => `[[img:${name}|m]]`;

/**
 * `markedQuiz` with an image in EVERY place a question can carry one: the question text, the text
 * answer, each choice option, and the presenter notes. All names are distinct.
 */
export function mediaQuiz(): QuizWire {
  const quiz = markedQuiz();
  // Themes 0-1 only: 45 names, under the 64-ref cap; themes 2-3 stay text-only on purpose.
  quiz.themes.slice(0, 2).forEach((theme, t) =>
    theme.questions.forEach((question, q) => {
      question.text += ` ${img(mediaName("q", t, q))}`;
      question.notes += ` ${img(mediaName("n", t, q))}`;
      if (question.type === "text") question.answer += ` ${img(mediaName("a", t, q))}`;
      else
        question.options = question.options.map((o, i) => `${o} ${img(mediaName("o", t, q, i))}`);
    }),
  );
  return quiz;
}

/** Every distinct library name the quiz references. */
export function allMediaNames(quiz: QuizWire): string[] {
  const names = new Set<string>();
  for (const theme of quiz.themes)
    for (const q of theme.questions)
      for (const text of [
        q.text,
        q.notes ?? "",
        q.type === "text" ? q.answer : "",
        ...(q.type === "choice" ? q.options : []),
      ])
        for (const m of text.matchAll(/\[\[img:([^|\]]+)/g)) names.add(m[1] ?? "");
  return [...names];
}

export interface Harness {
  db: Database;
  clock: Clock;
  presence: FakePresence;
  core: RoomCore;
  owner: { deviceId: string; token: string };
  /** A second core over the same SQLite file: models a Durable Object rebuilt after eviction. */
  rebuild(): RoomCore;
}

export function createHarness(
  quiz: unknown = markedQuiz(),
  sub = "owner-sub",
  extra: Record<string, unknown> = {},
): Harness {
  const db = new Database(":memory:");
  const clock: Clock = { now: 1_000_000 };
  const presence = new FakePresence();
  const core = new RoomCore(testEnv(db, clock, presence));
  const created = core.createRoom(JSON.stringify({ quiz, teams: ["Red", "Blue"], ...extra }), sub);
  if (!created.ok) throw new Error(`create failed: ${created.code}`);
  return {
    db,
    clock,
    presence,
    core,
    owner: { deviceId: created.deviceId, token: created.token },
    rebuild: () => new RoomCore(testEnv(db, clock, presence)),
  };
}

export type Frame = Record<string, unknown> & { t: string };

export function first(outcome: Outcome): Frame {
  const raw = outcome.reply[0];
  if (raw === undefined) throw new Error("no reply");
  return JSON.parse(raw) as Frame;
}

export function sendFrame(core: RoomCore, deviceId: string, frame: unknown): Outcome {
  return core.handleFrame(deviceId, JSON.stringify(frame));
}

export function cmdFrame(rev: number, epoch: number, c: unknown, id = crypto.randomUUID()) {
  return { t: "cmd", id, rev, epoch, c };
}

export function mint(h: Harness, kind: "viewer" | "privileged"): string {
  const outcome = sendFrame(h.core, h.owner.deviceId, {
    t: "admin",
    id: crypto.randomUUID(),
    a: { type: "mint", kind },
  });
  const op = outcome.registry?.[0];
  if (!op || op.op !== "register") throw new Error("no code minted");
  return op.code;
}

export function viewer(h: Harness): { deviceId: string; token: string } {
  const redeemed = h.core.redeemViewer(mint(h, "viewer"));
  if (!redeemed.ok) throw new Error(`redeem failed: ${redeemed.code}`);
  return redeemed;
}

/** The current (rev, epoch) for the active operator. */
export function position(h: Harness): { rev: number; epoch: number } {
  const snap = JSON.parse(h.core.snapshot(h.owner.deviceId)) as { rev: number; epoch: number };
  return { rev: snap.rev, epoch: snap.epoch };
}

export function drive(h: Harness, c: unknown): Frame {
  const { rev, epoch } = position(h);
  return first(sendFrame(h.core, h.owner.deviceId, cmdFrame(rev, epoch, c)));
}

const FORBIDDEN_KEYS = new Set([
  "answer",
  "notes",
  "correctIndex",
  "correctIndexes",
  "priv",
  "devices",
  "codes",
  "token",
  "token_hash",
]);

function walkKeys(value: unknown, out: string[]): void {
  if (Array.isArray(value)) value.forEach((v) => walkKeys(v, out));
  else if (typeof value === "object" && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      out.push(key);
      walkKeys(inner, out);
    }
  }
}

/** What the walk itself knows: derived only from accepted commands, never from a frame. */
export interface LeakModel {
  revealed: boolean;
  open: { t: number; q: number } | null;
}

/**
 * The L1 invariants (a)-(d) for one viewer-bound string. `[]` means no violation. With a model,
 * rule (b) is judged against the walk's own bookkeeping (an answer may appear only after an
 * accepted reveal on the open question), so a schema-legal frame that wrongly claims
 * `reveal:true` is still caught. Without one (real-socket suite) the frame's own flag is used.
 */
export function leakViolations(text: string, model?: LeakModel): string[] {
  const frame = JSON.parse(text) as { view?: Record<string, unknown> };
  const violations: string[] = [];
  if (text.includes("NOTE_")) violations.push("note marker present");
  const view = frame.view;
  const frameOpen = view?.["open"] as
    | { themeIndex: number; questionIndex: number }
    | null
    | undefined;
  const frameRevealed = view?.["reveal"] === true;
  const revealed = model ? model.revealed : frameRevealed;
  const open = model
    ? model.open && { themeIndex: model.open.t, questionIndex: model.open.q }
    : frameOpen;
  if (model && view && frameRevealed !== model.revealed) {
    violations.push(
      `view.reveal=${String(frameRevealed)} but the walk says ${String(model.revealed)}`,
    );
  }
  for (const match of text.matchAll(/ANS_(\d+)_(\d+)_x9/g)) {
    const allowed =
      revealed &&
      open &&
      match[1] === String(open.themeIndex) &&
      match[2] === String(open.questionIndex);
    if (!allowed) violations.push(`answer marker ${match[0]} outside its revealed question`);
  }
  if (
    !revealed &&
    view &&
    ("answerText" in view || "correctOption" in view || "correctOptions" in view)
  ) {
    violations.push("answer field on an unrevealed view");
  }
  const keys: string[] = [];
  walkKeys(frame, keys);
  for (const key of keys) if (FORBIDDEN_KEYS.has(key)) violations.push(`forbidden key ${key}`);
  return violations;
}
