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
    expect(normalizeSettings({ presenterFullscreen: true }).presenterFullscreen).toBe(true);
    expect(normalizeSettings({ presenterFullscreen: false }).presenterFullscreen).toBe(false);
  });

  test("imports frozen Godot snake_case settings", () => {
    expect(
      normalizeSettings({
        theme_mode: "light",
        team_count: 4,
        background_image: "abc.webp",
        background_dim: 0.35,
        reduced_motion: true,
        presenter_fullscreen: true,
        last_quiz_id: "demo",
      }),
    ).toMatchObject({
      themeMode: "light",
      teamCount: 4,
      backgroundImage: "abc.webp",
      backgroundDim: 0.5,
      reducedMotion: true,
      presenterFullscreen: true,
      lastQuizId: "demo",
    });
  });

  test("resolves auto against the system preference", () => {
    expect(resolveThemeMode("auto", true)).toBe("dark");
    expect(resolveThemeMode("auto", false)).toBe("light");
    expect(resolveThemeMode("dark", false)).toBe("dark");
    expect(resolveThemeMode("light", true)).toBe("light");
  });
});
