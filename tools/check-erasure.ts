import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// `erased_subjects.sub` holds `v1:HMAC(sub)`, never a raw sub (library/erasure.ts). Every check must bind
// `erasure.lookup(sub)` to `json_each(?)`; a raw comparison silently never matches and fails OPEN.

/** Not an alias: the keyword that follows the table name. */
const KEYWORD =
  /^(WHERE|ON|JOIN|INNER|LEFT|RIGHT|CROSS|SET|VALUES|USING|GROUP|ORDER|LIMIT|AND|OR)$/i;
const CMP = String.raw`\s*(?:=|==|<>|!=|<|>|\bLIKE\b|\bIS\b)`;

/** Replaces comments with blanks (keeps offsets and line numbers). Line `//` only after whitespace: URLs stay. */
const blank = (s: string): string =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));

/** Text after `from` up to the close of the enclosing subquery (or the end of the string literal / statement). */
function clause(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return text.slice(from, i);
    else if (c === "`" || c === '"' || c === ";") return text.slice(from, i);
  }
  return text.slice(from);
}

/** Findings of one source text: raw comparisons against `erased_subjects.sub`, or listings of it. */
export function scan(source: string): { line: number; why: string }[] {
  const text = blank(source);
  const out: { line: number; why: string }[] = [];
  const lineOf = (i: number): number => text.slice(0, i).split("\n").length;
  for (const m of text.matchAll(/\berased_subjects\b(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    const alias = m[1] && !KEYWORD.test(m[1]) ? m[1] : null;
    const rest = clause(text, m.index + m[0].length - (m[1] && !alias ? m[1].length : 0));
    const names = [String.raw`erased_subjects\.`, ...(alias ? [`\\b${alias}\\.`] : [])].join("|");
    const before = text.slice(Math.max(0, m.index - 300), m.index);
    // Where a bare `sub` can only mean this table: `FROM erased_subjects [alias] WHERE ...` and `JOIN erased_subjects [alias] ON ...`.
    const bare =
      /^\s*(?:WHERE|ON)\b/i.test(rest) || (/\bJOIN\s*$/i.test(before) && /^\s*ON\b/i.test(rest));
    const RAW_IN = String.raw`\s+IN\s*\(\s*(?!SELECT\s+value\s+FROM\s+json_each)`;
    const hits = [
      // qualified, either side, anywhere (`e.sub =`, `l.publisher_sub = e.sub`, `e.sub IN (?)`)
      new RegExp(`(?:${names})sub(?:${CMP}|${RAW_IN})`, "i"),
      new RegExp(`${CMP}\\s*(?:${names})sub\\b`, "i"),
    ];
    if (bare)
      hits.push(
        new RegExp(`(?<![\\w.])sub(?:${CMP}|${RAW_IN})`, "i"), // `sub = ?`, `sub IN (?)`
        new RegExp(`(?:=|==|<>|!=|<|>)\\s*sub\\b(?![\\w.(])`, "i"), // `? = sub`
      );
    if (hits.some((re) => re.test(rest)))
      out.push({ line: lineOf(m.index), why: "raw comparison against erased_subjects.sub" });
    // `SELECT sub ... FROM erased_subjects`: the keyed ids are not subs
    if (/\bFROM\s*$/i.test(before) && /SELECT\s+(?:\w+\.)?sub\b[^;`"]*$/i.test(before))
      out.push({
        line: lineOf(m.index),
        why: "lists erased_subjects.sub (keyed ids are not subs)",
      });
  }
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

if (import.meta.main) {
  const findings: string[] = [];
  for (const file of walk(join(process.cwd(), "library")))
    for (const f of scan(readFileSync(file, "utf8")))
      findings.push(`${file.slice(process.cwd().length + 1)}:${f.line} ${f.why}`);
  if (findings.length > 0) {
    for (const f of findings) console.error(`ERASURE ${f}`);
    console.error(
      "Use `sub IN (SELECT value FROM json_each(?))` with `erasure.lookup(sub)` (library/erasure.ts).",
    );
    process.exit(1);
  }
  console.log("erasure guard: no raw erased_subjects.sub comparison in library/");
}
