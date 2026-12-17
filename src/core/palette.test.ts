import { describe, expect, test } from "bun:test";
import tokens from "../../design/tokens.json";
import { contrastRatio, defaultBase, mix, normalizeHex, resolveAppearance } from "./palette";

function checkCanvas(hex: string): void {
  const resolved = resolveAppearance(
    { themeMode: "dark", backgroundColor: hex, accentColor: "", focusColor: "" },
    defaultBase("dark"),
  );
  const vars = resolved.vars;
  const layers = ["--bg", "--surface", "--raised", "--sunken"];
  const warning = tokens.presets.quiet[resolved.mode].warning;
  const hostNote = mix(vars["--sunken"] ?? "", warning, 0.09);
  for (const layer of layers) {
    const layerHex = vars[layer] ?? "";
    for (const [ink, minimum] of [
      ["--text", 4.5],
      ["--muted", 4.5],
      ["--faint", 4.5],
      ["--warning-text", 4.5],
      ["--accent-text", 4.5],
      ["--control", 3],
      ["--focus", 3],
    ] as const) {
      const ratio = contrastRatio(vars[ink] ?? "", layerHex);
      if (ratio < minimum) {
        throw new Error(`contrast ${ratio.toFixed(2)} for ${hex} ${ink} on ${layer}`);
      }
      expect(ratio).toBeGreaterThanOrEqual(minimum);
    }
  }
  for (const ink of ["--text", "--muted", "--faint", "--warning-text", "--accent-text"] as const) {
    const ratio = contrastRatio(vars[ink] ?? "", hostNote);
    if (ratio < 4.5) {
      throw new Error(`contrast ${ratio.toFixed(2)} for ${hex} ${ink} on host note`);
    }
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  }
}

describe("custom palette guardrails", () => {
  test("normalizes hex input and ignores alpha", () => {
    expect(normalizeHex("#abc")).toBe("#aabbcc");
    expect(normalizeHex("f5b544ff")).toBe("#f5b544");
    expect(normalizeHex("#3ddc97")).toBe("#3ddc97");
    expect(normalizeHex("nope")).toBeNull();
    expect(normalizeHex(42)).toBeNull();
  });

  test("mid-tone background still yields readable text and muted ink", () => {
    const resolved = resolveAppearance(
      {
        themeMode: "dark",
        backgroundColor: "#808080",
        accentColor: "",
        focusColor: "",
      },
      defaultBase("dark"),
    );
    const bg = resolved.vars["--bg"] ?? "";
    const surface = resolved.vars["--surface"] ?? "";
    const text = resolved.vars["--text"] ?? "";
    const muted = resolved.vars["--muted"] ?? "";
    expect(contrastRatio(text, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, surface)).toBeGreaterThanOrEqual(4.5);
  });

  test("custom accent keeps ink and control edges readable", () => {
    const finalBase = defaultBase("dark");
    for (const accent of ["#ff0", "#000", "#777", "#3ddc97"]) {
      const resolved = resolveAppearance(
        {
          themeMode: "dark",
          backgroundColor: "",
          accentColor: accent,
          focusColor: "",
        },
        finalBase,
      );
      const fill = resolved.vars["--accent"] ?? "";
      const ink = resolved.vars["--accent-ink"] ?? "";
      const link = resolved.vars["--accent-text"] ?? "";
      const control = resolved.vars["--control"] ?? "";
      const focus = resolved.vars["--focus"] ?? "";
      expect(contrastRatio(ink, fill)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(link, finalBase.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(link, finalBase.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(control, finalBase.surface)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(focus, finalBase.surface)).toBeGreaterThanOrEqual(3);
    }
  });

  test("custom canvas and accent together stay readable", () => {
    const resolved = resolveAppearance(
      {
        themeMode: "dark",
        backgroundColor: "#f4efe6",
        accentColor: "#2457c5",
        focusColor: "#b3261e",
      },
      defaultBase("dark"),
    );
    const bg = resolved.vars["--bg"] ?? "";
    const surface = resolved.vars["--surface"] ?? "";
    const text = resolved.vars["--text"] ?? "";
    const muted = resolved.vars["--muted"] ?? "";
    expect(resolved.mode).toBe("light");
    expect(contrastRatio(text, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, surface)).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(resolved.vars["--accent-ink"] ?? "", resolved.vars["--accent"] ?? ""),
    ).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(resolved.vars["--accent-text"] ?? "", surface)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrastRatio(resolved.vars["--focus"] ?? "", surface)).toBeGreaterThanOrEqual(3);
  });

  test("every sampled canvas keeps all derived layers readable", () => {
    const steps = Array.from({ length: 16 }, (_, index) => index * 17);
    for (const r of steps) {
      for (const g of steps) {
        for (const b of steps) {
          checkCanvas(
            `#${r.toString(16).padStart(2, "0")}${g
              .toString(16)
              .padStart(2, "0")}${b.toString(16).padStart(2, "0")}`,
          );
        }
      }
    }
    for (const hex of ["#0066ff", "#0078cf", "#447799", "#886688", "#808080", "#f4efe6"]) {
      checkCanvas(hex);
    }
  });

  test("near-threshold dark canvas clears every text role on all layers", () => {
    const resolved = resolveAppearance(
      {
        themeMode: "dark",
        backgroundColor: "#0078cf",
        accentColor: "",
        focusColor: "",
      },
      defaultBase("dark"),
    );
    expect(resolved.mode).toBe("dark");
    const vars = resolved.vars;
    const hostNote = mix(vars["--sunken"] ?? "", tokens.presets.quiet.dark.warning, 0.09);
    for (const ink of [
      "--text",
      "--muted",
      "--faint",
      "--warning-text",
      "--accent-text",
    ] as const) {
      for (const layer of ["--bg", "--surface", "--raised", "--sunken"]) {
        expect(contrastRatio(vars[ink] ?? "", vars[layer] ?? "")).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(vars[ink] ?? "", hostNote)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("custom mid-tone light canvas guards warning text on canvas and host note", () => {
    const resolved = resolveAppearance(
      {
        themeMode: "dark",
        backgroundColor: "#808080",
        accentColor: "",
        focusColor: "",
      },
      defaultBase("dark"),
    );
    expect(resolved.mode).toBe("light");
    const warningText = resolved.vars["--warning-text"] ?? "";
    for (const layer of ["--bg", "--surface", "--raised", "--sunken"]) {
      expect(contrastRatio(warningText, resolved.vars[layer] ?? "")).toBeGreaterThanOrEqual(4.5);
    }
    const hostNote = mix(resolved.vars["--sunken"] ?? "", tokens.presets.quiet.light.warning, 0.09);
    expect(contrastRatio(warningText, hostNote)).toBeGreaterThanOrEqual(4.5);
  });

  test("custom focus is nudged to a visible UI edge", () => {
    const resolved = resolveAppearance(
      {
        themeMode: "light",
        backgroundColor: "#ffffff",
        accentColor: "",
        focusColor: "#ffff00",
      },
      defaultBase("light"),
    );
    const focus = resolved.vars["--focus"] ?? "";
    expect(contrastRatio(focus, resolved.vars["--bg"] ?? "#ffffff")).toBeGreaterThanOrEqual(3);
  });

  test("no custom colours leaves the generated tokens alone", () => {
    const resolved = resolveAppearance(
      {
        themeMode: "dark",
        backgroundColor: "",
        accentColor: "",
        focusColor: "",
      },
      defaultBase("dark"),
    );
    expect(resolved.vars).toEqual({});
    expect(resolved.mode).toBe("dark");
  });
});
