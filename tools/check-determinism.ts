import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "src-tauri"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(test|spec)\.(ts|tsx)$/.test(entry) || full.includes(`${join(ROOT, "e2e")}`))
      out.push(full);
  }
  return out;
}

const BANNED: Array<[RegExp, string]> = [
  [/waitForTimeout\s*\(/, "waitForTimeout"],
  [/Bun\.sleep(Sync)?\s*\(/, "Bun.sleep"],
  [/setTimeout\s*\(\s*(?:async\s*)?\(\s*\)\s*=>\s*\{?\s*\}?\s*,/, "empty setTimeout"],
  [/\.catch\s*\(\s*\(\s*\)\s*=>\s*(?:\{\s*\}|undefined|null|void 0)\s*\)/, "swallowed catch"],
];

const findings: string[] = [];
for (const file of walk(ROOT)) {
  const text = readFileSync(file, "utf8");
  for (const [pattern, label] of BANNED) {
    if (pattern.test(text)) {
      findings.push(`${file.replace(`${ROOT}\\`, "")}: ${label}`);
    }
  }
}

if (findings.length > 0) {
  for (const finding of findings) console.error(`DETERMINISM ${finding}`);
  console.error("Tests must wait on state, not time, and must not swallow errors.");
  process.exit(1);
}
console.log("determinism guard: no sleeps or swallowed errors in tests");
