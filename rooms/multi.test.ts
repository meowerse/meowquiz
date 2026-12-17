import { describe, expect, test } from "bun:test";
import { createHarness, drive, position, viewer } from "./test-fixtures";

const quiz = {
  schema: 3,
  title: "Multiple room",
  version: "1",
  themes: [
    {
      name: "T",
      questions: [
        {
          type: "multi",
          text: "Pick A and C",
          options: ["A", "B", "C", "D"],
          correct: [0, 2],
          notes: "NOTE_SECRET",
        },
      ],
    },
  ],
};

describe("connected rooms: multiple-correct protocol and answer secrecy", () => {
  test("operator toggles the set, reveal publishes correctOptions only after reveal, viewer never sees answers or notes", () => {
    const h = createHarness(quiz);
    const v = viewer(h);
    const publicFrames: string[] = [];
    const readViewer = (): Record<string, unknown> => {
      const raw = h.core.snapshot(v.deviceId);
      publicFrames.push(raw);
      const frame = JSON.parse(raw) as { view: Record<string, unknown>; quiz?: unknown };
      expect(frame.quiz).toBeDefined();
      expect(JSON.stringify(frame)).not.toContain("NOTE_SECRET");
      expect(JSON.stringify(frame)).not.toContain("correctIndexes");
      return frame.view;
    };

    expect(drive(h, { type: "select_question", theme: 0, question: 0 }).t).toBe("ack");
    let view = readViewer();
    expect(view).toMatchObject({ reveal: false, pickedOption: null, pickedOptions: [] });
    expect(JSON.stringify(view)).not.toMatch(/correctOption|answerText|correct/);

    expect(drive(h, { type: "pick_option", option: 0 }).t).toBe("nack");
    expect(drive(h, { type: "toggle_option", option: 4 }).t).toBe("nack");
    expect(drive(h, { type: "toggle_option", option: 0 }).t).toBe("ack");
    expect(drive(h, { type: "toggle_option", option: 2 }).t).toBe("ack");
    view = readViewer();
    expect(view).toMatchObject({ reveal: false, pickedOptions: [0, 2] });
    expect(JSON.stringify(view)).not.toMatch(/correctOption|answerText|correct/);

    expect(drive(h, { type: "reveal_answer" }).t).toBe("ack");
    view = readViewer();
    expect(view).toMatchObject({
      reveal: true,
      pickedOption: null,
      pickedOptions: [0, 2],
      correctOption: null,
      correctOptions: [0, 2],
      answerText: "A. A; C. C",
    });
    expect(JSON.stringify(view)).not.toContain("NOTE_SECRET");
    for (const raw of publicFrames) {
      expect(raw).not.toContain("correctIndexes");
      expect(raw).not.toContain("NOTE_SECRET");
    }

    // after reveal, toggling is refused
    expect(drive(h, { type: "toggle_option", option: 1 }).t).toBe("nack");
  });

  test("seeded open multi question keeps pickedOptions before and after reveal", () => {
    const seed = {
      scores: [0, 0],
      answered: [],
      open: { themeIndex: 0, questionIndex: 0 },
      reveal: false,
      pickedOption: null,
      pickedOptions: [0, 2],
    };
    const h = createHarness(quiz, "owner-sub", { seed });
    const v = viewer(h);
    const before = JSON.parse(h.core.snapshot(v.deviceId)) as {
      view: { reveal: boolean; pickedOptions?: number[]; correctOptions?: number[] };
    };
    expect(before.view.reveal).toBe(false);
    expect(before.view.pickedOptions).toEqual([0, 2]);
    expect(before.view.correctOptions).toBeUndefined();
    expect(h.core.viewerState()).not.toContain("correctOptions");
    // The privileged session keeps the selection and can reveal normally.
    expect(drive(h, { type: "reveal_answer" }).t).toBe("ack");
    expect(position(h).rev).toBe(1);
  });
});
