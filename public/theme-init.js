/* Pre-paint theme: runs before CSS so the projector never flashes white. */
(function () {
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
    const theme = dark ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.preset = "quiet";
    document.documentElement.style.colorScheme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0b0c0f" : "#f7f3ec");
  } catch {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.dataset.preset = "quiet";
  }
})();
