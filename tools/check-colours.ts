import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "src-tauri",
  "playwright-report",
  "test-results",
]);
const SKIP_FILES = new Set(["tokens.gen.css"]);
const EXT = /\.(ts|tsx|css)$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (EXT.test(entry) && !SKIP_FILES.has(entry) && !/\.test\./.test(entry)) out.push(full);
  }
  return out;
}

const HEX = /#[0-9a-fA-F]{3,8}\b/g;
const FUNCS = /\b(?:rgba?|hsla?|oklch|lab|lch)\(/g;
const ALLOW = /url\(#|href="#|data:|var\(--/;

const findings: string[] = [];
for (const file of walk(join(ROOT, "src"))) {
  const text = readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  for (const match of text.matchAll(HEX)) {
    const line = text.slice(0, match.index ?? 0).split("\n").length;
    const lineText = text.split("\n")[line - 1] ?? "";
    if (ALLOW.test(lineText)) continue;
    findings.push(`${file.replace(`${ROOT}\\`, "").replace(`${ROOT}/`, "")}:${line} ${match[0]}`);
  }
  for (const match of text.matchAll(FUNCS)) {
    const line = text.slice(0, match.index ?? 0).split("\n").length;
    findings.push(`${file.replace(`${ROOT}\\`, "").replace(`${ROOT}/`, "")}:${line} ${match[0]}`);
  }
}

if (findings.length > 0) {
  for (const finding of findings) console.error(`COLOUR ${finding}`);
  console.error("Use design tokens (var(--...)); raw colours are banned outside tokens.gen.css.");
  process.exit(1);
}
console.log("colour guard: no raw colours outside tokens");
