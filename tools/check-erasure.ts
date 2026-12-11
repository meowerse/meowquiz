import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// `erased_subjects.sub` holds `v1:HMAC(sub)`, never a raw sub (library/erasure.ts). Every check must bind
// `erasure.lookup(sub)` to `json_each(?)`; a raw comparison silently never matches and fails OPEN.
const ROOT = join(process.cwd(), "library");
const BAD: [RegExp, string][] = [
  [
    /FROM\s+erased_subjects(\s+\w+)?\s+WHERE\s+(\w+\.)?sub\s*=/i,
    "raw comparison against erased_subjects.sub",
  ],
  [
    /SELECT\s+(\w+\.)?sub\b[^;`"]*FROM\s+erased_subjects/i,
    "lists erased_subjects.sub (keyed ids are not subs)",
  ],
];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const findings: string[] = [];
for (const file of walk(ROOT)) {
  // Statements span lines: test each file as one string, report the line of the match.
  const text = readFileSync(file, "utf8");
  for (const [re, why] of BAD) {
    const g = new RegExp(re.source, `${re.flags}g`);
    for (const m of text.matchAll(g))
      findings.push(
        `${file.slice(process.cwd().length + 1)}:${text.slice(0, m.index).split("\n").length} ${why}`,
      );
  }
}

if (findings.length > 0) {
  for (const f of findings) console.error(`ERASURE ${f}`);
  console.error(
    "Use `sub IN (SELECT value FROM json_each(?))` with `erasure.lookup(sub)` (library/erasure.ts).",
  );
  process.exit(1);
}
console.log("erasure guard: no raw erased_subjects.sub comparison in library/");
