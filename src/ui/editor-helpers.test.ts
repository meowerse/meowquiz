import { describe, expect, test } from "bun:test";
import {
  clampCorrectIndex,
  insertTokenAt,
  moveItem,
  removeAt,
  replaceOption,
} from "./editor-helpers";

describe("editor helpers", () => {
  test("moveItem swaps neighbours and refuses out-of-range moves", () => {
    const items = ["a", "b", "c"];
    expect(moveItem(items, 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(items, 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveItem(items, 0, -1)).toBe(items);
    expect(moveItem(items, 9, 1)).toBe(items);
    expect(items).toEqual(["a", "b", "c"]);
  });

  test("removeAt drops one item and keeps the original", () => {
    const items = ["a", "b", "c"];
    expect(removeAt(items, 1)).toEqual(["a", "c"]);
    expect(removeAt(items, 9)).toBe(items);
    expect(items).toEqual(["a", "b", "c"]);
  });

  test("replaceOption edits in place and clamps the correct index", () => {
    expect(replaceOption(["a", "b"], 1, "B")).toEqual(["a", "B"]);
    expect(replaceOption(["a"], 9, "x")).toEqual(["a"]);
    expect(clampCorrectIndex(-1, 4)).toBe(0);
    expect(clampCorrectIndex(9, 4)).toBe(3);
    expect(clampCorrectIndex(2, 0)).toBe(0);
  });

  test("insertTokenAt honours the caret, replaces selections and pads words", () => {
    const token = "[[img:a.webp|m]]";
    expect(insertTokenAt("", token)).toBe(token);
    expect(insertTokenAt("Кот", token)).toBe(`Кот ${token}`);
    expect(insertTokenAt("Кот сидит", token, 3)).toBe(`Кот ${token} сидит`);
    expect(insertTokenAt("Кот сидит", token, 0)).toBe(`${token} Кот сидит`);
    expect(insertTokenAt("Кот сидит", token, 3, 9)).toBe(`Кот ${token}`);
    expect(insertTokenAt("Кот сидит", token, 99)).toBe(`Кот сидит ${token}`);
    expect(insertTokenAt("Кот  сидит", token, 3)).toBe(`Кот ${token}  сидит`);
  });
});
