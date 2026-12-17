import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
