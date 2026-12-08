import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  workers: 2,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4173",
    trace: "retain-on-failure",
    // Existing specs select by Russian text; i18n.spec.ts / *-en specs override the locale.
    locale: "ru-RU",
    extraHTTPHeaders: { "Accept-Language": "ru-RU,ru;q=0.9" },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // PW_EXTERNAL_SERVER: the server runs elsewhere (scripts/e2e-webkit.sh serves dist from the host).
  webServer: process.env["PW_EXTERNAL_SERVER"]
    ? undefined
    : {
        command: "bun tools/serve-dist.ts",
        url: "http://127.0.0.1:4173",
        reuseExistingServer: false,
        timeout: 30_000,
      },
});
