import { expect, test } from "bun:test";
import { validateNickname, assignNickname, generatedName, skeleton } from "./nickname";

test("normalization, scripts, reserved and blocked skeletons", () => {
  for (const [raw, reason] of [
    ["A", "length"],
    ["A".repeat(21), "length"],
    ["12", "length"],
    ["Анna", "mixed_script"],
    ["Ведущий", "reserved"],
    ["Вeдущий", "reserved"],
    ["Teacher_1", "reserved"],
    ["h0st", "reserved"],
    ["shіt", "blocked"],
    ["5h.it", "blocked"],
    ["б-л-я", "blocked"],
    ["[[img:x]]", "charset"],
    ["<script>", "charset"],
    ["=cmd", "charset"],
    ["ab\u202e", "charset"],
    ["a\u200bb", "charset"],
    ["ab\tcd", "charset"],
    ["ab🙂", "charset"],
    ["az\u0483", "charset"],
  ] as const)
    expect(validateNickname(raw)).toEqual({ reason });
  expect(validateNickname("  Аня  ")).toEqual({ nick: "Аня" });
  expect(validateNickname("ＡＢ  Кот")).toEqual({ nick: "AB Кот" });
  expect(validateNickname("Dickens")).toEqual({ nick: "Dickens" });
  expect(validateNickname("Blue_2", ["blue"])).toEqual({ reason: "reserved" });
});
test("collision suffixes and all generated names", () => {
  expect(assignNickname("Кот", ["Kot"])).toEqual({ nick: "Кот 2" });
  expect(assignNickname("Кот", ["Кот", "Kot 2", "Kot 4"])).toEqual({ nick: "Кот 3" });
  expect(assignNickname("A".repeat(20), ["A".repeat(20)])).toEqual({ nick: "A".repeat(18) + " 2" });
  for (const lang of ["ru", "en"] as const) {
    const names = Array.from({ length: 50 }, (_, i) => generatedName(lang, i));
    for (const name of names) expect(validateNickname(name)).toEqual({ nick: name });
    expect(new Set(names.map(skeleton)).size).toBe(50);
  }
});
