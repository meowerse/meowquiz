import { describe, expect, test } from "bun:test";
import { parseQuiz } from "../src/core/quiz";
import { MAX_MEDIA_REFS, publicRefs, quizRefs, refsValid } from "./media";
import { LIMITS } from "./protocol";
import {
  allMediaNames,
  createHarness,
  drive,
  markedQuiz,
  mediaName,
  mediaQuiz,
  viewer,
} from "./test-fixtures";

const quizOf = (wire = mediaQuiz()) => parseQuiz(wire, "room");

describe("quizRefs / publicRefs (the projection rule)", () => {
  test("a privileged device sees every ref: text, answer, options and presenter notes", () => {
    const refs = quizRefs(quizOf());
    expect(refs.toSorted()).toEqual(allMediaNames(mediaQuiz()).toSorted());
    expect(refs).toContain(mediaName("n", 0, 0)); // notes
    expect(quizRefs(quizOf(markedQuiz()))).toEqual([]);
  });

  test("the public view shows the open question and options, the answer only after reveal, never notes", () => {
    const quiz = quizOf();
    const open = { themeIndex: 0, questionIndex: 0 }; // (0+0)%2==0: a text question
    expect(publicRefs({ open: null, reveal: false }, quiz)).toEqual([]);
    expect(publicRefs({ open, reveal: false }, quiz)).toEqual([mediaName("q", 0, 0)]);
    const revealed = publicRefs(
      { open, reveal: true, answerText: "ANS [[img:" + mediaName("a", 0, 0) + "]]" },
      quiz,
    );
    expect(revealed.toSorted()).toEqual([mediaName("a", 0, 0), mediaName("q", 0, 0)].toSorted());
    expect(revealed).not.toContain(mediaName("n", 0, 0));
    // a choice question: its option images come with the question
    const choice = publicRefs({ open: { themeIndex: 0, questionIndex: 1 }, reveal: false }, quiz);
    expect(choice).toContain(mediaName("q", 0, 1));
    expect(choice).toContain(mediaName("o", 0, 1, 2));
    expect(choice).not.toContain(mediaName("n", 0, 1));
    // an out-of-range open index (a view never builds one) is nothing, not a throw
    expect(
      publicRefs({ open: { themeIndex: 99, questionIndex: 99 }, reveal: false }, quiz),
    ).toEqual([]);
  });

  test("the same file used as a question image and an answer image is public while either use is", () => {
    const wire = markedQuiz();
    const shared = mediaName("q", 0, 0);
    const [first] = wire.themes[0]?.questions ?? [];
    if (first?.type === "text") {
      first.text += ` [[img:${shared}]]`;
      first.answer += ` [[img:${shared}]]`;
    }
    const quiz = quizOf(wire);
    const open = { themeIndex: 0, questionIndex: 0 };
    expect(publicRefs({ open, reveal: false }, quiz)).toEqual([shared]);
    expect(publicRefs({ open, reveal: true, answerText: `ANS [[img:${shared}]]` }, quiz)).toEqual([
      shared,
    ]);
  });

  test("refsValid: library names only, at most 64", () => {
    expect(refsValid([])).toBe(true);
    expect(refsValid([mediaName("q", 0, 0)])).toBe(true);
    expect(refsValid(["cat.webp"])).toBe(false); // legacy local name
    expect(refsValid([`${"a".repeat(24)}.webm`])).toBe(false); // rooms carry no video
    expect(refsValid([`${"A".repeat(24)}.png`])).toBe(false); // upper case
    expect(refsValid([`${"a".repeat(23)}.png`])).toBe(false);
    expect(
      refsValid(
        Array.from({ length: MAX_MEDIA_REFS }, (_, i) => `${i.toString(16).padStart(24, "0")}.png`),
      ),
    ).toBe(true);
    expect(
      refsValid(
        Array.from(
          { length: MAX_MEDIA_REFS + 1 },
          (_, i) => `${i.toString(16).padStart(24, "0")}.png`,
        ),
      ),
    ).toBe(false);
  });
});

describe("room create with media", () => {
  test("a library-named image quiz is accepted; the stored quiz text is NOT rewritten", () => {
    const wire = mediaQuiz();
    const h = createHarness(wire);
    expect(h.core.hasMedia()).toBe(true);
    const snap = JSON.parse(h.core.snapshot(h.owner.deviceId)) as {
      quiz: typeof wire;
      quizRev: string;
    };
    expect(snap.quiz.themes[0]?.questions[0]?.text).toContain(`[[img:${mediaName("q", 0, 0)}|m]]`);
    expect(createHarness(markedQuiz()).core.hasMedia()).toBe(false);
  });

  test("a non-library name or too many refs is QUIZ_INVALID (not the retired QUIZ_HAS_MEDIA)", () => {
    for (const bad of ["cat.webp", `${"A".repeat(24)}.png`]) {
      const wire = markedQuiz();
      const q = wire.themes[0]?.questions[0];
      if (q) q.text = `look [[img:${bad}]]`;
      expect(() => createHarness(wire)).toThrow("QUIZ_INVALID");
    }
    const many = markedQuiz();
    const q = many.themes[0]?.questions[0];
    if (q)
      q.text = Array.from(
        { length: 65 },
        (_, i) => `[[img:${i.toString(16).padStart(24, "0")}.png]]`,
      ).join(" ");
    expect(() => createHarness(many)).toThrow("QUIZ_INVALID");
  });
});

describe("mediaAccess: devices, reveal, revoke, budget", () => {
  const A = mediaName("a", 0, 0);
  const Q = mediaName("q", 0, 0);
  const N = mediaName("n", 0, 0);

  test("the answer image is denied before reveal for a joined viewer AND a paired display, allowed after", () => {
    const h = createHarness(mediaQuiz());
    const joined = viewer(h);
    const display = h.core.pairViewer(h.owner.token, "owner-sub", "f".repeat(64));
    if (!display.ok) throw new Error("pair failed");
    const displayId = display.deviceId;
    const may = (id: string, name: string): boolean => h.core.mediaAccess(id, name).ok;

    // idle: nothing is public
    for (const id of [joined.deviceId, displayId])
      expect([Q, A, N].map((n) => may(id, n))).toEqual([false, false, false]);

    drive(h, { type: "select_question", theme: 0, question: 0 });
    for (const id of [joined.deviceId, displayId]) {
      expect(may(id, Q)).toBe(true); // the question image is shown to the audience
      expect(may(id, A)).toBe(false); // the CORRECT ANSWER image is not, before reveal
      expect(may(id, N)).toBe(false); // presenter notes: never
    }
    drive(h, { type: "reveal_answer" });
    for (const id of [joined.deviceId, displayId]) {
      expect(may(id, A)).toBe(true);
      expect(may(id, Q)).toBe(true);
      expect(may(id, N)).toBe(false);
      expect(may(id, mediaName("a", 1, 1))).toBe(false); // an unrelated question's image
    }
    // the owner device is privileged: everything, including the notes image
    expect([Q, A, N].map((n) => h.core.mediaAccess(h.owner.deviceId, n).ok)).toEqual([
      true,
      true,
      true,
    ]);
  });

  test("an image of an unrelated quiz and a malformed name are refused the same way", () => {
    const h = createHarness(mediaQuiz());
    const v = viewer(h);
    drive(h, { type: "select_question", theme: 0, question: 0 });
    const stranger = `${"e".repeat(24)}.webp`;
    for (const id of [v.deviceId, h.owner.deviceId]) {
      expect(h.core.mediaAccess(id, stranger)).toEqual({ ok: false, code: "FORBIDDEN" });
      expect(h.core.mediaAccess(id, "../etc/passwd")).toEqual({ ok: false, code: "FORBIDDEN" });
    }
    expect(h.core.mediaAccess("nobody", Q)).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  test("a revoked viewer, a closed room and an unknown room read nothing", () => {
    const h = createHarness(mediaQuiz());
    const v = viewer(h);
    drive(h, { type: "select_question", theme: 0, question: 0 });
    expect(h.core.mediaAccess(v.deviceId, Q).ok).toBe(true);
    h.core.revokeDevice(v.deviceId);
    expect(h.core.mediaAccess(v.deviceId, Q)).toEqual({ ok: false, code: "FORBIDDEN" });
    h.core.markClosed();
    expect(h.core.mediaAccess(h.owner.deviceId, Q)).toEqual({ ok: false, code: "ROOM_CLOSED" });
  });

  test("lifetime media budgets are per class: the audience cannot drain the operator, and vice versa", () => {
    const h = createHarness(mediaQuiz());
    drive(h, { type: "select_question", theme: 0, question: 0 });
    const v = viewer(h);
    expect(
      h.db.query("SELECT name FROM sqlite_master WHERE name LIKE 'media_budget%'").all(),
    ).toEqual([]); // created by the first GET
    for (let i = 0; i < LIMITS.mediaPerRoom; i += 1) {
      expect(h.core.mediaAccess(v.deviceId, Q).ok).toBe(true);
    }
    expect(h.core.mediaAccess(v.deviceId, Q)).toEqual({ ok: false, code: "RATE_LIMITED" });
    // the exhausted audience pool leaves the privileged pool untouched
    expect(h.core.mediaAccess(h.owner.deviceId, Q).ok).toBe(true);
    // a refused (not allowed) read never spends the budget
    expect(h.db.query("SELECT gets FROM media_budget").get()).toEqual({
      gets: LIMITS.mediaPerRoom,
    });
    expect(h.db.query("SELECT gets FROM media_budget_priv").get()).toEqual({ gets: 1 });
    h.db.exec(`UPDATE media_budget_priv SET gets = ${LIMITS.mediaPerRoomPrivileged}`);
    expect(h.core.mediaAccess(h.owner.deviceId, Q)).toEqual({ ok: false, code: "RATE_LIMITED" });
  });
});
