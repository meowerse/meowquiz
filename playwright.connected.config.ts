import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Connected journeys: rooms Worker + synthetic-auth build on one origin. Separate from the offline
// suite (whose fixtures forbid anything but the static server). Run: bun run e2e:connected
export default defineConfig({
  testDir: "e2e-connected",
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4180",
    trace: "retain-on-failure",
    locale: "ru-RU",
    extraHTTPHeaders: { "Accept-Language": "ru-RU,ru;q=0.9" },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "bun tools/serve-connected.ts",
      url: "http://127.0.0.1:4180/favicon.svg",
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "bun tools/serve-dist.ts",
      url: "http://127.0.0.1:4182/favicon.svg",
      reuseExistingServer: false,
      timeout: 30_000,
      env: { PORT: "4182", DIST_DIR: resolve("dist-arena-guest") },
    },
  ],
});
