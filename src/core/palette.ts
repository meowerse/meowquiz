import tokens from "../../design/tokens.json";

export type ColorMode = "dark" | "light";

export interface AppearanceInput {
  themeMode: ColorMode;
  backgroundColor: string;
  accentColor: string;
  focusColor: string;
  /** Panel fill opacity over the wallpaper; omitted keeps the CSS default. */
  panelOpacity?: number;
}

export interface BasePalette {
  mode: ColorMode;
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
  focus: string;
}

export interface ResolvedAppearance {
  mode: ColorMode;
  vars: Record<string, string>;
}

type Rgb = { r: number; g: number; b: number };

const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const BLACK: Rgb = { r: 0, g: 0, b: 0 };

function hexPart(value: number): string {
  return value.toString(16).padStart(2, "0");
}

function toHex(color: Rgb): string {
  return `#${hexPart(color.r)}${hexPart(color.g)}${hexPart(color.b)}`;
}

/** Accepts #rgb, #rgba, #rrggbb, #rrggbbaa, with or without #. */
export function normalizeHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let raw = value.trim().toLowerCase().replace(/^#/, "");
  if (/^[0-9a-f]{3,4}$/.test(raw)) {
    raw = raw
      .slice(0, 3)
      .split("")
      .map((part) => part + part)
      .join("");
  }
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/.test(raw)) return null;
  return `#${raw.slice(0, 6)}`;
}

function toRgb(hex: string): Rgb {
  const clean = hex.replace("#", "");
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

function channel(value: number): number {
  const normal = value / 255;
  return normal <= 0.03928 ? normal / 12.92 : ((normal + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex: string): number {
  const { r, g, b } = toRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

export function mix(a: string, b: string, amount: number): string {
  const first = toRgb(a);
  const second = toRgb(b);
  const ratio = Math.min(Math.max(amount, 0), 1);
  return toHex({
    r: Math.round(first.r + (second.r - first.r) * ratio),
    g: Math.round(first.g + (second.g - first.g) * ratio),
    b: Math.round(first.b + (second.b - first.b) * ratio),
  });
}

/** Nudges `fg` toward black/white until it clears `minimum` against `bg`. */
export function ensureContrast(fg: string, bg: string, minimum: number): string {
  if (contrastRatio(fg, bg) >= minimum) return fg;
  const target =
    contrastRatio(toHex(BLACK), bg) >= contrastRatio(toHex(WHITE), bg)
      ? toHex(BLACK)
      : toHex(WHITE);
  let current = fg;
  for (let step = 1; step <= 20; step += 1) {
    current = mix(fg, target, step / 20);
    if (contrastRatio(current, bg) >= minimum) return current;
  }
  return target;
}

function bestInk(bg: string): string {
  const dark = normalizeHex(tokens.presets.quiet.dark.accentInk) ?? toHex(BLACK);
  const light = normalizeHex(tokens.presets.quiet.light.surface) ?? toHex(WHITE);
  return contrastRatio(dark, bg) >= contrastRatio(light, bg) ? dark : light;
}

export function defaultBase(mode: ColorMode): BasePalette {
  const palette = tokens.presets.quiet[mode];
  return {
    mode,
    bg: palette.bg,
    surface: palette.surface,
    raised: palette.raised,
    sunken: palette.sunken,
    line: palette.line,
    text: palette.text,
    muted: palette.muted,
    faint: palette.faint,
    accent: palette.accent,
    accentInk: palette.accentInk,
    accentText: palette.accentText,
    control: palette.control,
    focus: palette.focus,
  };
}

/**
 * Applies custom colours with guardrails: readable text/muted on the chosen
 * canvas, a visible accent ink, and a 3:1 control/focus edge. Empty strings mean
 * "use the generated token value".
 */
export function resolveAppearance(
  input: AppearanceInput,
  base: BasePalette = defaultBase(input.themeMode),
): ResolvedAppearance {
  const customBg = normalizeHex(input.backgroundColor);
  const customAccent = normalizeHex(input.accentColor);
  const customFocus = normalizeHex(input.focusColor);
  const mode: ColorMode = customBg ? (luminance(customBg) < 0.18 ? "dark" : "light") : base.mode;
  const vars: Record<string, string> = {};

  const bg = customBg ?? base.bg;
  let surface = base.surface;
  let raised = base.raised;
  let sunken = base.sunken;
  if (customBg) {
    const palette = tokens.presets.quiet[mode];
    const light = toHex(WHITE);
    const dark = toHex(BLACK);
    const text = ensureContrast(palette.text, bg, 4.5);
    // Surfaces normally sit nearer the light; near the contrast threshold flip
    // them away from the ink so a single text colour still clears 4.5 on all.
    surface = mix(bg, light, 0.08);
    raised = mix(bg, light, 0.16);
    sunken = mix(bg, dark, 0.24);
    if (mode === "dark") {
      if (contrastRatio(text, surface) < 4.5) surface = mix(bg, dark, 0.08);
      if (contrastRatio(text, raised) < 4.5) raised = mix(bg, dark, 0.16);
    } else if (contrastRatio(text, sunken) < 4.5) {
      sunken = mix(bg, light, 0.06);
    }
    let muted = ensureContrast(mix(text, bg, 0.35), bg, 4.5);
    let faint = ensureContrast(mix(text, bg, 0.55), bg, 4.5);
    let warningText = ensureContrast(palette.warningText, bg, 4.5);
    const hostNote = mix(sunken, palette.warning, 0.09);
    for (const layer of [surface, raised, sunken, hostNote]) {
      muted = ensureContrast(muted, layer, 4.5);
      faint = ensureContrast(faint, layer, 4.5);
      warningText = ensureContrast(warningText, layer, 4.5);
    }
    muted = ensureContrast(muted, bg, 4.5);
    faint = ensureContrast(faint, bg, 4.5);
    warningText = ensureContrast(warningText, bg, 4.5);
    const line = mix(text, bg, 0.2);

    vars["--bg"] = bg;
    vars["--surface"] = surface;
    vars["--raised"] = raised;
    vars["--sunken"] = sunken;
    vars["--line"] = line;
    vars["--text"] = text;
    vars["--muted"] = muted;
    vars["--faint"] = faint;
    vars["--warning-text"] = warningText;
  }

  if (customBg || customAccent || customFocus) {
    const accent = customAccent ?? base.accent;
    const ink = ensureContrast(bestInk(accent), accent, 4.5);
    let accentText = ensureContrast(accent, bg, 4.5);
    let control = ensureContrast(accent, bg, 3);
    let focus = customFocus ?? accentText;
    for (const layer of [surface, raised, sunken]) {
      accentText = ensureContrast(accentText, layer, 4.5);
      control = ensureContrast(control, layer, 3);
      focus = ensureContrast(focus, layer, 3);
    }
    accentText = ensureContrast(accentText, bg, 4.5);
    control = ensureContrast(control, bg, 3);
    focus = ensureContrast(focus, bg, 3);
    vars["--accent"] = accent;
    vars["--accent-ink"] = ink;
    vars["--accent-text"] = accentText;
    vars["--control"] = control;
    vars["--focus"] = focus;
  }

  if (input.panelOpacity !== undefined && Number.isFinite(input.panelOpacity)) {
    vars["--panel-opacity"] = String(Math.min(Math.max(input.panelOpacity, 0.55), 1));
  }

  return { mode, vars };
}
