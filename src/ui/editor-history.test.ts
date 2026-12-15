import { describe, expect, test } from "bun:test";
import { createDemoQuiz } from "../core/quiz";
import { EditorHistory } from "./editor-history";

const original = { quiz: createDemoQuiz("en"), theme: 0 };
const edit = (title: string) => ({ quiz: { ...original.quiz, title }, theme: 1 });

describe("editor history", () => {
  test("continuous typing groups by field and pause, structural edits always stand alone", () => {
    const history = new EditorHistory();
    history.start(original);
    history.record(original, "title", 0);
    history.record(edit("A"), "title", 20);
    history.record(edit("AB"), "title", 1000);
    history.record(edit("ABC"), "notes", 1001);
    const changed = edit("Notes");
    history.record(changed);
    const reordered = {
      quiz: { ...changed.quiz, themes: changed.quiz.themes.toReversed() },
      theme: 2,
    };
    expect(history.move("undo", reordered)).toBe(changed);
    expect(history.move("undo", changed)).toEqual(edit("ABC"));
    expect(history.move("undo", edit("ABC"))).toEqual(edit("AB"));
    expect(history.move("undo", edit("AB"))).toBe(original);
    expect(history.canUndo).toBe(false);
    expect(history.move("redo", original)).toEqual(edit("AB"));
    history.record(edit("AB"));
    expect(history.canRedo).toBe(false);
  });

  test("bounded undo still permits full reset, an undoable operation", () => {
    const history = new EditorHistory();
    history.start(original);
    for (let i = 0; i < 120; i++) history.record(edit(String(i)));
    const latest = edit("latest");
    expect(history.move("reset", latest)).toBe(original);
    expect(history.move("undo", original)).toBe(latest);
    for (let i = 0; i < 79; i++) expect(history.move("undo", latest)).not.toBeNull();
    expect(history.canUndo).toBe(false);
    expect(history.move("reset", latest)).toBe(original);
  });

  test("opening or saving replaces both history stacks and the reset baseline", () => {
    const history = new EditorHistory();
    history.start(original);
    history.record(original);
    history.record(edit("one"));
    history.move("undo", edit("two"));
    const saved = edit("saved");
    history.start(saved);
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
    expect(history.atStart(saved.quiz)).toBe(true);
    expect(history.move("reset", edit("later"))).toBe(saved);
    history.start(null);
    expect(history.move("reset", saved)).toBeNull();
  });
});
