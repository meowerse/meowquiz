import { expect, test } from "bun:test";
import { cell, csv, tsv, exportFilename } from "./export-cells";

test("formula guard precedes format-specific encoding", () => {
  for (const value of [
    "=1+1",
    "+7 999",
    "-x",
    "@SUM(A1)",
    " =1",
    "\t=1",
    "\nx",
    "\r",
    "＝1",
    "\u3000＋",
    "\u00a0－",
    "＠",
  ]) {
    expect(cell(value)).toBe("'" + value);
    expect(tsv([[value]])).toBe("'" + value.replace(/[\t\r\n]/g, " "));
  }
  expect(cell(-3)).toBe(-3);
  expect(() => cell(Infinity)).toThrow();
  expect(csv([["a=b", "", -3, "a,b", 'a"b', "a\nb", "\t=1", "\nx"]])).toBe(
    '\uFEFFa=b,,-3,"a,b","a""b","a\nb",\'\t=1,"\'\nx"',
  );
  expect(
    csv(
      [
        [1.2, "a;b"],
        [-3, "1.2"],
      ],
      ";",
    ),
  ).toBe('\uFEFF1,2;"a;b"\r\n-3;1.2');
  expect(exportFilename("../", new Date(0), "answers")).toBe("results-1970-01-01-answers.csv");
});

// Independent quoted-field reader for comma-separated fixtures.
function read(text: string) {
  const rows: string[][] = [[]];
  let quoted = false,
    field = "";
  for (let i = 1; i <= text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === "," || c === "\r" || c === undefined)) {
      rows.at(-1)?.push(field);
      field = "";
      if (c === "\r") {
        i++;
        rows.push([]);
      }
    } else field += c;
  }
  return rows;
}
test("walk all text columns after CSV round trip", () => {
  const rows = [
    ["=title", "+nick", "-prompt", "@option", "  ＝answer"],
    ['a"b', "a,b", "a\nb", "a\r\nb", ""],
  ];
  const output = csv(rows);
  expect(output.split("\uFEFF")).toHaveLength(2);
  const parsed = read(output);
  for (const value of parsed.flat()) expect(value.trimStart()).not.toMatch(/^[=+\-@＝＋－＠]/u);
  expect(parsed).toEqual(rows.map((row) => row.map((v) => String(cell(v)))));
});
