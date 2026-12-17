import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tokens = JSON.parse(readFileSync(resolve(here, "../design/tokens.json"), "utf8"));

const cssVar = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

// Shared v1 canonical colour roles mapped to existing local variables so runtime overrides keep resolving.
const COLOR_ALIASES = [
  ["bg", "bg"],
  ["surface", "surface"],
  ["surface-raised", "raised"],
  ["fg", "text"],
  ["fg-muted", "muted"],
  ["line", "line"],
  ["accent", "accent"],
  ["on-accent", "accent-ink"],
  ["accent-text", "accent-text"],
  ["success", "success"],
  ["warning", "warning"],
  ["danger", "danger"],
  ["info", "info"],
  ["focus", "focus"],
  ["scrim", "scrim"],
];
const SPACE_ALIASES = ["xs", "sm", "md", "lg", "xl", "xxl", "xxxl", "huge"];
const RADIUS_ALIASES = ["sm", "md", "lg", "xl"];
const WEIGHT_ALIASES = [
  ["regular", 400],
  ["medium", 500],
  ["semibold", 600],
  ["bold", 700],
];
const colorAliasLines = COLOR_ALIASES.map(
  ([canonical, local]) => `  --meow-color-${canonical}: var(--${local});`,
);

function block(selector, entries, extraLines = []) {
  const lines = Object.entries(entries)
    .filter(([key]) => key !== "elevation")
    .map(([key, value]) => `  --${cssVar(key)}: ${value};`);
  lines.push(`  --elevation: ${entries.elevation};`);
  lines.push(...extraLines);
  return `${selector} {\n${lines.join("\n")}\n}`;
}

const preset = tokens.presets.quiet;

const out = [
  "/* Generated from design/tokens.json by scripts/gen-tokens.mjs. Do not edit. */",
  block(":root", preset.dark, colorAliasLines),
  block('[data-theme="light"]', preset.light, colorAliasLines),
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
  ...SPACE_ALIASES.map((key, index) => `  --meow-space-${index + 1}: var(--space-${key});`),
  ...RADIUS_ALIASES.map((key) => `  --meow-radius-${key}: var(--radius-${key});`),
  ...WEIGHT_ALIASES.map(([name, value]) => `  --meow-font-weight-${name}: ${value};`),
  "}",
  "",
].join("\n");

const target = resolve(here, "../src/styles/tokens.gen.css");

if (process.argv.includes("--check")) {
  let current = null;
  try {
    current = readFileSync(target, "utf8");
  } catch {
    // Missing output is stale; --check never writes.
  }
  if (current !== out) {
    console.error("tokens.gen.css is out of date; run `bun run tokens`.");
    process.exitCode = 1;
  } else {
    console.log("tokens.gen.css is up to date");
  }
} else {
  writeFileSync(target, out);
  console.log(`tokens.gen.css written (${out.length} bytes)`);
}
