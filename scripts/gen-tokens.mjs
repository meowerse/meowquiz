import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tokens = JSON.parse(readFileSync(resolve(here, "../design/tokens.json"), "utf8"));

const cssVar = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function block(selector, colors) {
  const lines = Object.entries(colors).map(([key, value]) => `  --${cssVar(key)}: ${value};`);
  return `${selector} {\n${lines.join("\n")}\n}`;
}

const { graphite, quiet } = tokens.presets;

const out = [
  "/* Generated from design/tokens.json by scripts/gen-tokens.mjs. Do not edit. */",
  block(":root", graphite.dark),
  block('[data-theme="light"]', graphite.light),
  block('[data-preset="quiet"]', quiet.dark),
  block('[data-preset="quiet"][data-theme="light"]', quiet.light),
  ":root {",
  ...Object.entries(tokens.radius).map(([key, value]) => `  --radius-${key}: ${value}px;`),
  ...Object.entries(tokens.space).map(([key, value]) => `  --space-${key}: ${value}px;`),
  `  --scrim-floor: ${tokens.scrimFloor};`,
  "  --font-body: 'Golos Text Variable', system-ui, sans-serif;",
  "  --font-mono: 'JetBrains Mono Variable', ui-monospace, monospace;",
  "}",
  "",
].join("\n");

writeFileSync(resolve(here, "../src/styles/tokens.gen.css"), out);
console.log(`tokens.gen.css written (${out.length} bytes)`);
