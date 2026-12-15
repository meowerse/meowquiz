import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Library journey: the real library Worker app + BFF behind the static server (tools/library-e2e-api.ts)
// with a fake Auth issuer, one origin. Run: bun run library:e2e
const origin = `http://127.0.0.1:${process.env["MQ_LIBRARY_PORT"] ?? "4181"}`;
export default defineConfig({
  testDir: "e2e-library",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    baseURL: origin,
    trace: "retain-on-failure",
    locale: "ru-RU",
    reducedMotion: "reduce",
    extraHTTPHeaders: { "Accept-Language": "ru-RU,ru;q=0.9" },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "bun tools/serve-dist.ts",
    url: `${origin}/favicon.svg`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      PORT: new URL(origin).port,
      DIST_DIR: resolve("dist-library"),
      MQ_API_MODULE: resolve("tools/library-e2e-api.ts"),
      E2E_ORIGIN: origin,
    },
  },
});
