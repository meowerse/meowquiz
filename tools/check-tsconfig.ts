import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const config = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as {
  compilerOptions?: Record<string, unknown>;
  include?: string[];
};

const required = [
  "strict",
  "noUncheckedIndexedAccess",
  "noImplicitOverride",
  "verbatimModuleSyntax",
];
const missing = required.filter((flag) => config.compilerOptions?.[flag] !== true);
if (missing.length > 0) {
  console.error(`TSCONFIG weakening detected: ${missing.join(", ")} must be true`);
  process.exit(1);
}

const includes = config.include ?? [];
for (const directory of ["src", "tools"]) {
  if (!includes.includes(directory)) {
    console.error(`TSCONFIG must include "${directory}"`);
    process.exit(1);
  }
}

const SKIP = new Set(["node_modules", "dist", ".git", "src-tauri"]);
function countTs(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) total += countTs(full);
    else if (/\.(ts|tsx)$/.test(entry)) total += 1;
  }
  return total;
}

const srcFiles = countTs(join(ROOT, "src"));
if (srcFiles === 0) {
  console.error("TSCONFIG found no source files; include patterns are broken");
  process.exit(1);
}
console.log(`tsconfig guard: strict flags present, ${srcFiles} source files covered`);
