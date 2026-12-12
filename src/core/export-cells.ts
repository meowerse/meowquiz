type Cell = string | number;
type Rows = readonly (readonly Cell[])[];
export function cell(value: Cell): Cell {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("non-finite cell");
    return value;
  }
  return /^[\t\r\n]|^[ \u00a0\u3000]*[=+\-@＝＋－＠]/u.test(value) ? "'" + value : value;
}
export function csv(rows: Rows, separator: "," | ";" = ",") {
  return (
    "\uFEFF" +
    rows
      .map((row) =>
        row
          .map((value) => {
            const guarded = cell(value);
            if (typeof guarded === "number")
              return separator === ";" ? String(guarded).replace(".", ",") : String(guarded);
            return guarded.includes(separator) || /["\r\n]/.test(guarded)
              ? '"' + guarded.replaceAll('"', '""') + '"'
              : guarded;
          })
          .join(separator),
      )
      .join("\r\n")
  );
}
export function tsv(rows: Rows) {
  return rows
    .map((row) => row.map((value) => String(cell(value)).replace(/[\t\r\n]/g, " ")).join("\t"))
    .join("\r\n");
}
export function exportFilename(
  title: string,
  date: Date,
  table: "participants" | "questions" | "answers",
) {
  const base =
    Array.from(title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, ""))
      .slice(0, 40)
      .join("") || "results";
  return base + "-" + date.toISOString().slice(0, 10) + "-" + table + ".csv";
}
