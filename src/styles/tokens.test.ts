import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tokens from "../../design/tokens.json";
import { QUIZ_LIMITS } from "../contracts/quiz";

type Colors = {
  bg: string;
  surface: string;
  raised: string;
  sunken: string;
  line: string;
  text: string;
  muted: string;
  faint: string;
  accent: string;
  accentInk: string;
  accentText: string;
  control: string;
  brand: string;
  brandInk: string;
  success: string;
  danger: string;
  warning: string;
  warningText: string;
  info: string;
  focus: string;
};
type Preset = { dark: Colors; light: Colors };
const SURFACES = ["bg", "surface", "raised", "sunken"] as const;

function tint(color: string, base: string, amount: number): string {
  const first = color.replace("#", "");
  const second = base.replace("#", "");
  const channels = [0, 2, 4].map((offset) => {
    const left = Number.parseInt(first.slice(offset, offset + 2), 16);
    const right = Number.parseInt(second.slice(offset, offset + 2), 16);
    return Math.round(left * amount + right * (1 - amount))
      .toString(16)
      .padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

function expectContrast(
  foreground: string,
  background: string,
  minimum: number,
  label: string,
): void {
  const ratio = contrast(foreground, background);
  if (ratio < minimum) {
    throw new Error(`${label}: ${ratio.toFixed(2)} < ${minimum}`);
  }
  expect(ratio).toBeGreaterThanOrEqual(minimum);
}

function channelValue(hex: string, offset: number): number {
  const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const clean = hex.replace("#", "");
  return (
    0.2126 * channelValue(clean, 0) +
    0.7152 * channelValue(clean, 2) +
    0.0722 * channelValue(clean, 4)
  );
}

function contrast(a: string, b: string): number {
  const lighter = Math.max(luminance(a), luminance(b));
  const darker = Math.min(luminance(a), luminance(b));
  return (lighter + 0.05) / (darker + 0.05);
}

const presets = tokens.presets as Record<string, Preset>;

for (const [presetName, preset] of Object.entries(presets)) {
  for (const [mode, colors] of Object.entries(preset)) {
    describe(`${presetName}/${mode}`, () => {
      test("body text meets WCAG AA on the canvas", () => {
        expect(contrast(colors.text, colors.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors.text, colors.surface)).toBeGreaterThanOrEqual(4.5);
      });

      test("text and status roles clear WCAG AA on every opaque layer", () => {
        for (const token of [
          "text",
          "muted",
          "faint",
          "accentText",
          "success",
          "danger",
          "warningText",
          "info",
        ] as const) {
          for (const surface of SURFACES) {
            expectContrast(
              colors[token],
              colors[surface],
              4.5,
              `${presetName}/${mode} ${token} on ${surface}`,
            );
          }
        }
      });

      test("status and accent text stay readable on their tinted backgrounds", () => {
        const checks: Array<[keyof Colors, string, string]> = [
          ["warningText", "host note", tint(colors.warning, colors.sunken, 0.09)],
          ["muted", "host note", tint(colors.warning, colors.sunken, 0.09)],
          ["text", "warning badge on surface", tint(colors.warning, colors.surface, 0.22)],
          ["text", "warning badge on canvas", tint(colors.warning, colors.bg, 0.22)],
          ["success", "success tint on raised", tint(colors.success, colors.raised, 0.16)],
          ["success", "success tint on surface", tint(colors.success, colors.surface, 0.14)],
          ["success", "verdict tint on canvas", tint(colors.success, colors.bg, 0.16)],
          ["danger", "danger tint on raised", tint(colors.danger, colors.raised, 0.14)],
          ["danger", "danger tint on surface", tint(colors.danger, colors.surface, 0.16)],
          ["danger", "verdict tint on canvas", tint(colors.danger, colors.bg, 0.12)],
          ["muted", "info tint on surface", tint(colors.info, colors.surface, 0.08)],
          ["accentText", "accent tint on surface", tint(colors.accent, colors.surface, 0.16)],
          ["accentText", "accent-link tint", tint(colors.accentText, colors.surface, 0.12)],
          [
            "accentText",
            "quiz glyph tint",
            tint(colors.accentText, tint(colors.text, colors.surface, 0.03), 0.13),
          ],
          ["muted", "verdict bar success tint", tint(colors.success, colors.raised, 0.12)],
          ["muted", "verdict bar danger tint", tint(colors.danger, colors.raised, 0.12)],
        ];
        for (const [token, label, background] of checks) {
          expectContrast(
            colors[token],
            background,
            4.5,
            `${presetName}/${mode} ${token} on ${label}`,
          );
        }
      });

      test("fills carry their ink", () => {
        expectContrast(colors.accentInk, colors.accent, 4.5, `${presetName}/${mode} accentInk`);
        expectContrast(colors.brandInk, colors.brand, 4.5, `${presetName}/${mode} brandInk`);
      });

      test("interactive edges and the decorative mark meet the 3:1 UI floor", () => {
        for (const token of ["control", "focus", "brand"] as const) {
          for (const surface of SURFACES) {
            expectContrast(
              colors[token],
              colors[surface],
              3,
              `${presetName}/${mode} ${token} on ${surface}`,
            );
          }
        }
      });
    });
  }
}

test("scrim floor is high enough to read over a bright photo", () => {
  expect(tokens.scrimFloor).toBeGreaterThanOrEqual(0.5);
});

test("both modes ship every colour role the UI uses", () => {
  const preset = presets.quiet;
  expect(preset).toBeDefined();
  const required = [
    "bg",
    "surface",
    "raised",
    "sunken",
    "line",
    "text",
    "muted",
    "faint",
    "accent",
    "accentInk",
    "accentText",
    "control",
    "brand",
    "brandInk",
    "success",
    "danger",
    "warning",
    "warningText",
    "info",
    "focus",
    "scrim",
    "elevation",
  ];
  for (const mode of ["dark", "light"] as const) {
    const colors = preset?.[mode];
    expect(colors).toBeDefined();
    if (!colors) continue;
    for (const key of required) expect(colors).toHaveProperty(key);
  }
});

test("the web manifest stays in sync with the tokens", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../public/site.webmanifest", import.meta.url), "utf8"),
  ) as { background_color: string; theme_color: string };
  const dark = presets.quiet?.dark;
  if (!dark) throw new Error("quiet/dark tokens missing");
  expect(manifest.background_color).toBe(dark.bg);
  expect(manifest.theme_color).toBe(dark.bg);
});

test("every team slot has a distinct colour that carries its number ink", () => {
  expect(new Set(tokens.teams).size).toBe(tokens.teams.length);
  expect(tokens.teams.length).toBeGreaterThanOrEqual(QUIZ_LIMITS.maxTeams);
  for (const color of tokens.teams) {
    expect(contrast(tokens.teamInk, color)).toBeGreaterThanOrEqual(4.5);
  }
});

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const THEME_COLOR_ALIASES: ReadonlyArray<readonly [string, string]> = [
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
const ROOT_SPACE_ALIASES = [
  ["1", "xs"],
  ["2", "sm"],
  ["3", "md"],
  ["4", "lg"],
  ["5", "xl"],
  ["6", "xxl"],
  ["7", "xxxl"],
  ["8", "huge"],
] as const;
const ROOT_RADIUS_ALIASES = ["sm", "md", "lg", "xl"] as const;
const ROOT_WEIGHT_ALIASES = [
  ["regular", "400"],
  ["medium", "500"],
  ["semibold", "600"],
  ["bold", "700"],
] as const;

function parseBlocks(css: string): Array<{ selector: string; declarations: Map<string, string> }> {
  const blocks: Array<{ selector: string; declarations: Map<string, string> }> = [];
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (match[1] ?? "").trim();
    const declarations = new Map<string, string>();
    for (const line of (match[2] ?? "").split(";")) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      declarations.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    blocks.push({ selector, declarations });
  }
  return blocks;
}

test("generated CSS emits canonical colour aliases in both themes referencing local vars", () => {
  const css = readFileSync(join(ROOT, "src/styles/tokens.gen.css"), "utf8");
  const blocks = parseBlocks(css);
  expect(blocks.map((block) => block.selector)).toEqual([":root", '[data-theme="light"]', ":root"]);
  const expectedKeys = new Set(THEME_COLOR_ALIASES.map(([role]) => `--meow-color-${role}`));

  for (const block of blocks.slice(0, 2)) {
    const aliasKeys = [...block.declarations.keys()].filter((key) => key.startsWith("--meow-"));
    expect(aliasKeys.toSorted()).toEqual([...expectedKeys].toSorted());
    for (const [role, local] of THEME_COLOR_ALIASES) {
      expect(block.declarations.has(`--${local}`)).toBe(true);
      expect(block.declarations.get(`--meow-color-${role}`)).toBe(`var(--${local})`);
    }
  }
});

test("root-only canonical spacing, radius, and weight aliases live at :root", () => {
  const css = readFileSync(join(ROOT, "src/styles/tokens.gen.css"), "utf8");
  const [dark, light, root] = parseBlocks(css);
  if (!dark || !light || !root) throw new Error("generated tokens blocks missing");

  const expected = new Map<string, string>();
  for (const [index, local] of ROOT_SPACE_ALIASES) {
    expected.set(`--meow-space-${index}`, `var(--space-${local})`);
  }
  for (const key of ROOT_RADIUS_ALIASES) {
    expected.set(`--meow-radius-${key}`, `var(--radius-${key})`);
  }
  for (const [name, value] of ROOT_WEIGHT_ALIASES) {
    expected.set(`--meow-font-weight-${name}`, value);
  }

  expect(
    [...root.declarations.keys()].filter((key) => key.startsWith("--meow-")).toSorted(),
  ).toEqual([...expected.keys()].toSorted());
  for (const [key, value] of expected) {
    expect(root.declarations.get(key)).toBe(value);
    expect(dark.declarations.has(key)).toBe(false);
    expect(light.declarations.has(key)).toBe(false);
  }
  expect(css).not.toContain("--meow-font-size-");
});

test("token generator --check passes on committed output and does not rewrite a stale file", () => {
  const clean = spawnSync(process.execPath, ["scripts/gen-tokens.mjs", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  expect(clean.status).toBe(0);
  expect(clean.stdout).toContain("up to date");

  const dir = mkdtempSync(join(tmpdir(), "mq-tokens-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "design"), { recursive: true });
    mkdirSync(join(dir, "src/styles"), { recursive: true });
    copyFileSync(join(ROOT, "scripts/gen-tokens.mjs"), join(dir, "scripts/gen-tokens.mjs"));
    copyFileSync(join(ROOT, "design/tokens.json"), join(dir, "design/tokens.json"));
    const stale = "/* stale */\n";
    const target = join(dir, "src/styles/tokens.gen.css");
    writeFileSync(target, stale);

    const dirty = spawnSync(process.execPath, [join(dir, "scripts/gen-tokens.mjs"), "--check"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(dirty.status).not.toBe(0);
    expect(dirty.stderr).toContain("out of date");
    expect(readFileSync(target, "utf8")).toBe(stale);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
