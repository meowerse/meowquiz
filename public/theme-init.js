/* Pre-paint theme: runs before CSS so the projector never flashes white. */
(function () {
  const root = document.documentElement;
  function isHex(value) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
  }
  // Language before first paint: saved preference, else the first browser language.
  try {
    const pref = localStorage.getItem("meowquiz:language-pref");
    const first = (
      (navigator.languages && navigator.languages[0]) ||
      navigator.language ||
      ""
    ).toLowerCase();
    root.lang =
      pref === "ru" || pref === "en"
        ? pref
        : first === "ru" || first.indexOf("ru-") === 0
          ? "ru"
          : "en";
  } catch {
    // keep the document default
  }
  try {
    const stored = localStorage.getItem("meowquiz:theme");
    const mode =
      localStorage.getItem("meowquiz:theme-mode") || (stored === "light" ? "light" : "dark");
    const dark =
      mode === "auto"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
        : mode === "dark"
          ? true
          : mode === "light"
            ? false
            : stored !== "light";
    let theme = dark ? "dark" : "light";
    let vars = null;
    const raw = localStorage.getItem("meowquiz:appearance");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.vars && typeof parsed.vars === "object") {
        vars = parsed.vars;
        // Only a custom canvas pins the mode; otherwise "auto" must follow the OS.
        if (isHex(vars["--bg"]) && (parsed.mode === "dark" || parsed.mode === "light")) {
          theme = parsed.mode;
        }
      }
    }
    root.dataset.theme = theme;
    root.dataset.preset = "quiet";
    root.style.colorScheme = theme;
    let canvas = theme === "dark" ? "#0b0c0f" : "#f7f3ec";
    if (vars) {
      for (const name in vars) {
        if (/^--[a-z-]+$/.test(name) && isHex(vars[name])) {
          root.style.setProperty(name, vars[name]);
        }
      }
      if (isHex(vars["--bg"])) canvas = vars["--bg"];
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", canvas);
  } catch {
    root.dataset.theme = "dark";
    root.dataset.preset = "quiet";
  }
})();
