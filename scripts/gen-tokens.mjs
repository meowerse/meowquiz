import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tokens = JSON.parse(readFileSync(resolve(here, "../design/tokens.json"), "utf8"));

const cssVar = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function block(selector, entries) {
  const lines = Object.entries(entries)
    .filter(([key]) => key !== "elevation")
    .map(([key, value]) => `  --${cssVar(key)}: ${value};`);
  lines.push(`  --elevation: ${entries.elevation};`);
  return `${selector} {\n${lines.join("\n")}\n}`;
}

const preset = tokens.presets.quiet;

const out = [
  "/* Generated from design/tokens.json by scripts/gen-tokens.mjs. Do not edit. */",
  block(":root", preset.dark),
  block('[data-theme="light"]', preset.light),
  ":root {",
  ...Object.entries(tokens.radius).map(([key, value]) => `  --radius-${key}: ${value}px;`),
  ...Object.entries(tokens.space).map(([key, value]) => `  --space-${key}: ${value}px;`),
  ...Object.entries(tokens.motion.dur).map(([key, value]) => `  --motion-dur-${key}: ${value}ms;`),
  ...Object.entries(tokens.motion.ease).map(
    ([key, value]) => `  --motion-ease-${cssVar(key)}: ${value};`,
  ),
  ...tokens.teams.map((color, index) => `  --team-${index + 1}: ${color};`),
  `  --team-ink: ${tokens.teamInk};`,
  `  --scrim-floor: ${tokens.scrimFloor};`,
  '  --font-body: "Golos Text", system-ui, sans-serif;',
  "  --font-mono: ui-monospace, monospace;",
  "}",
  "",
].join("\n");

writeFileSync(resolve(here, "../src/styles/tokens.gen.css"), out);
console.log(`tokens.gen.css written (${out.length} bytes)`);
