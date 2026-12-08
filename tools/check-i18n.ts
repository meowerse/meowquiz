import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * UI copy is localised (ru + en) through src/i18n. Any Cyrillic left in code
 * (string, template, JSX text, regex) outside the allowlist is an untranslated string.
 * Comments are ignored. Test files may use Russian literals (assertions on the source copy).
 */
const ROOT = process.cwd();
const CYRILLIC = /[Ѐ-ӿ]/;
const ALLOW: Record<string, string> = {
  "src/i18n/ru.ts": "the Russian source dictionary",
  "src/i18n/en.ts": 'only the language names "Русский" and "Язык / Language"',
  "src/core/demo-quiz.ts": "authored demo quiz content, not UI copy",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\./.test(entry)) out.push(full);
  }
  return out;
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

const findings: string[] = [];
// rooms/ is server state: it must never hold translated text (clients render labels per language).
for (const file of [...walk(join(ROOT, "src")), ...walk(join(ROOT, "rooms"))]) {
  const rel = relative(ROOT, file).replaceAll("\\", "/");
  if (rel in ALLOW) continue;
  stripComments(readFileSync(file, "utf8"))
    .split("\n")
    .forEach((line, index) => {
      if (CYRILLIC.test(line)) findings.push(`${rel}:${index + 1} ${line.trim().slice(0, 80)}`);
    });
}

if (findings.length > 0) {
  for (const finding of findings) console.error(`I18N ${finding}`);
  console.error("Move UI copy into src/i18n/ru.ts and en.ts and use t()/tn().");
  process.exit(1);
}
console.log("i18n guard: no Cyrillic literals outside the dictionaries and demo data");
