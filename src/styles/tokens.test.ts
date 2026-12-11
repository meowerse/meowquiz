import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import tokens from "../../design/tokens.json";
import { QUIZ_LIMITS } from "../contracts/quiz";

type Colors = {
  bg: string;
  surface: string;
  raised: string;
  line: string;
  text: string;
  muted: string;
  accent: string;
  accentInk: string;
  accentText: string;
  control: string;
  brand: string;
  brandInk: string;
  success: string;
  danger: string;
};
type Preset = { dark: Colors; light: Colors };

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

      test("muted text stays readable", () => {
        expect(contrast(colors.muted, colors.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors.muted, colors.surface)).toBeGreaterThanOrEqual(4.5);
      });

      test("accent fill carries its ink", () => {
        expect(contrast(colors.accentInk, colors.accent)).toBeGreaterThanOrEqual(4.5);
      });

      test("accent text stays readable without a fill", () => {
        expect(contrast(colors.accentText, colors.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors.accentText, colors.surface)).toBeGreaterThanOrEqual(4.5);
      });

      test("interactive control edges meet the 3:1 UI floor", () => {
        expect(contrast(colors.control, colors.bg)).toBeGreaterThanOrEqual(3);
        expect(contrast(colors.control, colors.surface)).toBeGreaterThanOrEqual(3);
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
