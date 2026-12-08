import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

// Cross-browser smoke (Firefox, WebKit): offline, the first two game tests and the menu checks.
// WebKit needs system libs the dev host lacks, so it runs in the official Playwright container:
//   bun run build && bun run e2e:webkit        (scripts/e2e-webkit.sh; nothing is installed on the host)
// Firefox: bunx playwright test -c playwright.cross.config.ts --project=firefox   (needs `bunx playwright install firefox`)
export default defineConfig({
  ...base,
  testMatch: [
    "offline.spec.ts",
    "game.spec.ts",
    "matrix.spec.ts",
    "smoke.spec.ts",
    "presenter.spec.ts",
  ],
  grep: /after one visit|a new worker version|operator drives the projector|a choice question reveals|menu is clean|release flow|presenter mode|available offline/,
  projects: [
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
