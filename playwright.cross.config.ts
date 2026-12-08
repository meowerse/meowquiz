import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

// Cross-browser smoke (Firefox, WebKit): offline, the first two game tests and the menu checks.
// WebKit needs host libs (libicu74, libxml2) that this machine lacks; it fails at launch here.
// Run: bunx playwright test -c playwright.cross.config.ts   (needs `bunx playwright install firefox webkit`)
export default defineConfig({
  ...base,
  testMatch: ["offline.spec.ts", "game.spec.ts", "matrix.spec.ts"],
  grep: /after one visit|a new worker version|operator drives the projector|a choice question reveals|menu is clean/,
  projects: [
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
