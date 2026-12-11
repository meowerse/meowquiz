import { describe, expect, test } from "bun:test";
import {
  clampCorrectIndex,
  addOption,
  cryptoInt,
  insertTokenAt,
  moveItem,
  moveOption,
  removeOptionAt,
  shuffleOptionsOnce,
  removeAt,
  replaceOption,
} from "./editor-helpers";

const right = (s: { options: string[]; correctIndex: number }): string | undefined =>
  s.options[s.correctIndex];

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

  describe("option editing keeps the correct answer on its item", () => {
    const set = { options: ["a", "b", "c", "d", "e"], correctIndex: 2 };

    test("remove: earlier shifts, later keeps, the correct one clears to -1", () => {
      expect(removeOptionAt(set, 0)).toEqual({ options: ["b", "c", "d", "e"], correctIndex: 1 });
      expect(removeOptionAt(set, 4)).toEqual({ options: ["a", "b", "c", "d"], correctIndex: 2 });
      expect(removeOptionAt(set, 2)).toEqual({ options: ["a", "b", "d", "e"], correctIndex: -1 });
      expect(removeOptionAt(set, 9)).toBe(set);
      expect(removeOptionAt({ options: ["a"], correctIndex: -1 }, 0).correctIndex).toBe(-1);
    });

    test("move: every move and every correct index", () => {
      for (let correct = 0; correct < 5; correct += 1) {
        for (let from = 0; from < 5; from += 1) {
          for (const delta of [-1, 1]) {
            const input = { options: set.options, correctIndex: correct };
            const out = moveOption(input, from, delta);
            expect(right(out)).toBe(right(input));
          }
        }
      }
      expect(moveOption(set, 0, -1)).toBe(set);
    });

    test("shuffle once: a permutation, the correct item follows", () => {
      const out = shuffleOptionsOnce(set, cryptoInt);
      expect([...out.options].toSorted()).toEqual(["a", "b", "c", "d", "e"]);
      expect(right(out)).toBe("c");
      const reversed = shuffleOptionsOnce(set, () => 0); // deterministic rotation
      expect(right(reversed)).toBe("c");
      expect(
        shuffleOptionsOnce({ options: ["a", "b"], correctIndex: -1 }, cryptoInt).correctIndex,
      ).toBe(-1);
    });

    test("shuffle returns the permutation and grading by identity survives it", () => {
      const out = shuffleOptionsOnce(set, cryptoInt);
      expect(out.permutation).toHaveLength(5);
      // the item at each new slot is the original item the permutation names
      out.options.forEach((item, slot) => {
        expect(item).toBe(set.options.at(out.permutation[slot] ?? -1) ?? "");
      });
      expect(out.permutation[out.correctIndex]).toBe(set.correctIndex);
    });

    test("add appends without moving the correct answer and stops at the maximum", () => {
      expect(addOption(set, 6)).toEqual({ options: [...set.options, ""], correctIndex: 2 });
      expect(
        addOption({ options: ["a", "b", "c", "d", "e", "f"], correctIndex: 5 }, 6).options,
      ).toHaveLength(6);
      expect(addOption({ options: ["a", "b"], correctIndex: -1 }, 6).correctIndex).toBe(-1);
    });

    test("cryptoInt stays in range", () => {
      for (let i = 0; i < 200; i += 1) expect(cryptoInt(6)).toBeLessThan(6);
    });
  });
});
