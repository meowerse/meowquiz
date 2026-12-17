import { defaultBase, resolveAppearance, type AppearanceInput } from "../core/palette";

const VARS = [
  "--bg",
  "--surface",
  "--raised",
  "--sunken",
  "--line",
  "--text",
  "--muted",
  "--faint",
  "--warning-text",
  "--accent",
  "--accent-ink",
  "--accent-text",
  "--control",
  "--focus",
  "--panel-opacity",
];

/**
 * Applies theme mode and guarded custom colours to the document. Clearing the
 * previous overrides first matters: otherwise stale custom values would leak
 * into the next resolution on the projector.
 */
export function applyAppearance(
  input: AppearanceInput,
  persist = false,
  storedMode: "auto" | "dark" | "light" = input.themeMode,
): void {
  const root = document.documentElement;
  root.dataset.theme = input.themeMode;
  root.style.colorScheme = input.themeMode;
  for (const name of VARS) root.style.removeProperty(name);

  const resolved = resolveAppearance(input, defaultBase(input.themeMode));
  root.dataset.theme = resolved.mode;
  root.style.colorScheme = resolved.mode;
  for (const [name, value] of Object.entries(resolved.vars)) {
    root.style.setProperty(name, value);
  }
  root.dataset.preset = "quiet";
  if (persist) {
    try {
      localStorage.setItem("meowquiz:theme", resolved.mode);
      localStorage.setItem("meowquiz:theme-mode", storedMode);
      localStorage.setItem(
        "meowquiz:appearance",
        JSON.stringify({ mode: resolved.mode, vars: resolved.vars }),
      );
    } catch {
      // Private mode can reject writes; the in-memory palette still applies.
    }
  }
}
