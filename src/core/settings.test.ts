import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  resolveThemeMode,
  serializeSettings,
} from "./settings";
import { MANUAL_SETTINGS } from "../../e2e/manual-settings";

describe("settings", () => {
  test("the e2e manual-verdict seed is the canonical serialisation", () => {
    expect(MANUAL_SETTINGS).toBe(serializeSettings(normalizeSettings({})));
  });

  test("normalizes partial and legacy input with defaults", () => {
    // no stored value is an "existing file without the key": auto-return off
    expect(normalizeSettings(null)).toEqual({ ...DEFAULT_SETTINGS, verdictAutoReturn: 0 });
    expect(normalizeSettings({ themeMode: "light", teamCount: 9 })).toMatchObject({
      themeMode: "light",
      teamCount: 9,
    });
    expect(normalizeSettings({ teamCount: 40 }).teamCount).toBe(12);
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
    expect(
      normalizeSettings({ presenterFullscreen: false, presenterFullscreenMigrated: true })
        .presenterFullscreen,
    ).toBe(false);
    // Old false values predate the fullscreen default and are migrated once.
    expect(normalizeSettings({ presenterFullscreen: false }).presenterFullscreen).toBe(true);
    expect(normalizeSettings({}).timerAutoDelay).toBe(0);
    expect(normalizeSettings({ timerAutoDelay: 5 }).timerAutoDelay).toBe(5);
    expect(normalizeSettings({ timerAutoDelay: 7 }).timerAutoDelay).toBe(0);
    // Fresh install (no file): DEFAULT_SETTINGS carries 5; an existing file without the key is off.
    expect(DEFAULT_SETTINGS.verdictAutoReturn).toBe(5);
    expect(normalizeSettings({}).verdictAutoReturn).toBe(0);
    expect(normalizeSettings(DEFAULT_SETTINGS).verdictAutoReturn).toBe(5);
    expect(normalizeSettings({ verdictAutoReturn: 0 }).verdictAutoReturn).toBe(0);
    expect(normalizeSettings({ verdictAutoReturn: 8 }).verdictAutoReturn).toBe(8);
    expect(normalizeSettings({ verdictAutoReturn: 7 }).verdictAutoReturn).toBe(0);
    expect(normalizeSettings({ presenterMonitor: 2 }).presenterMonitor).toBe(2);
    expect(normalizeSettings({ presenterMonitor: -5 }).presenterMonitor).toBe(-1);
    expect(normalizeSettings({ presenterMonitor: 99 }).presenterMonitor).toBe(15);
    expect(normalizeSettings({ presenterMonitor: 1.5 }).presenterMonitor).toBe(-1);
    expect(normalizeSettings({ presenter_fullscreen: false }).presenterFullscreen).toBe(true);
    expect(
      normalizeSettings({ presenter_fullscreen: false, presenter_fullscreen_migrated: true })
        .presenterFullscreen,
    ).toBe(false);
    expect(normalizeSettings({ presenter_screen: 2 }).presenterMonitor).toBe(2);
    expect(normalizeSettings({ presenter_screen: 40 }).presenterMonitor).toBe(15);
    expect(normalizeSettings({ color: { r: 0.1, g: 0.2, b: 0.3 } }).backgroundColor).toBe(
      "#1a334d",
    );
    expect(normalizeSettings({ color: { r: 26, g: 51, b: 77 } }).backgroundColor).toBe("#1a334d");
    expect(normalizeSettings({ color: { r: 1, g: 2 } }).backgroundColor).toBe("");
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
        accent: "2457c5ff",
        background: "141722ff",
      }),
    ).toMatchObject({
      themeMode: "light",
      teamCount: 4,
      backgroundImage: "abc.webp",
      backgroundDim: 0.5,
      reducedMotion: true,
      presenterFullscreen: true,
      lastQuizId: "demo",
      accentColor: "#2457c5",
      backgroundColor: "#141722",
    });
    expect(
      normalizeSettings({
        accent: "f5b544ff",
        background: "0b0c0fff",
        accent_color: "3ddc97",
        background_color: "101820",
      }),
    ).toMatchObject({ accentColor: "#3ddc97", backgroundColor: "#101820" });
    expect(normalizeSettings({ accent: "f5b544ff", background: "0b0c0fff" })).toMatchObject({
      accentColor: "",
      backgroundColor: "",
    });
  });

  test("normalizes parity settings and window geometry", () => {
    expect(normalizeSettings({ panel_opacity: 0.2 }).panelOpacity).toBe(0.55);
    expect(normalizeSettings({ panelOpacity: 2 }).panelOpacity).toBe(1);
    expect(normalizeSettings({ presenter_scale: 3 }).presenterScale).toBe(2);
    expect(normalizeSettings({ ui_scale: 0.5 }).uiScale).toBe(0.8);
    expect(normalizeSettings({ timer_seconds: 45.7 }).timerSeconds).toBe(46);
    expect(normalizeSettings({ timerSeconds: -5 }).timerSeconds).toBe(0);
    expect(normalizeSettings({ window_size: [100, 100] })).toMatchObject({
      windowWidth: 960,
      windowHeight: 540,
    });
    expect(normalizeSettings({ window_position: [-200, 300] })).toMatchObject({
      windowX: -200,
      windowY: 300,
    });
    expect(normalizeSettings({ windowWidth: 90_000 }).windowWidth).toBe(7680);
    const parsed = normalizeSettings({
      panelOpacity: 0.7,
      presenterScale: 1.5,
      uiScale: 1.2,
      timerSeconds: 90,
      windowWidth: 1600,
      windowHeight: 900,
      windowX: 40,
      windowY: 20,
    });
    expect(normalizeSettings(JSON.parse(serializeSettings(parsed)))).toEqual(parsed);
  });

  test("resolves auto against the system preference", () => {
    expect(resolveThemeMode("auto", true)).toBe("dark");
    expect(resolveThemeMode("auto", false)).toBe("light");
    expect(resolveThemeMode("dark", false)).toBe("dark");
    expect(resolveThemeMode("light", true)).toBe("light");
  });
});
