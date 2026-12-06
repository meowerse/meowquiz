import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "src-tauri"]);
const PATTERN = /(?:oxlint|eslint)-disable[^\n]*/g;
const REASON = /--\s+\S.{9,}$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) out.push(full);
  }
  return out;
}

const findings: string[] = [];
for (const file of walk(ROOT)) {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(PATTERN)) {
      if (!REASON.test(match[0])) {
        findings.push(`${file.replace(`${ROOT}\\`, "")}:${index + 1} ${match[0].trim()}`);
      }
    }
  });
}

if (findings.length > 0) {
  for (const finding of findings) console.error(`DISABLE ${finding}`);
  console.error(
    'Every disable comment needs a reason: "// oxlint-disable-next-line rule -- because ..."',
  );
  process.exit(1);
}
console.log("disable guard: every suppression carries a reason");
