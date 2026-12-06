import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS, normalizeSettings, resolveThemeMode } from "./settings";

describe("settings", () => {
  test("normalizes partial and legacy input with defaults", () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ themeMode: "light", teamCount: 9 })).toMatchObject({
      themeMode: "light",
      teamCount: 5,
    });
    expect(normalizeSettings({ themeMode: "neon", teamCount: 1 })).toMatchObject({
      themeMode: "dark",
      teamCount: 2,
    });
    expect(normalizeSettings({ themeMode: "dark", reducedMotion: true }).reducedMotion).toBe(true);
    expect(normalizeSettings({ backgroundImage: "../evil.png" }).backgroundImage).toBe("");
    expect(normalizeSettings({ backgroundImage: "abc.webp" }).backgroundImage).toBe("abc.webp");
    expect(normalizeSettings({ backgroundDim: 0.1 }).backgroundDim).toBe(0.5);
    expect(normalizeSettings({ backgroundDim: 9 }).backgroundDim).toBe(0.85);
  });

  test("resolves auto against the system preference", () => {
    expect(resolveThemeMode("auto", true)).toBe("dark");
    expect(resolveThemeMode("auto", false)).toBe("light");
    expect(resolveThemeMode("dark", false)).toBe("dark");
    expect(resolveThemeMode("light", true)).toBe("light");
  });
});
