/*
  Local smoke of the staging bundle: `wrangler dev -c rooms/wrangler.staging.jsonc` (the real staging
  config: dist-staging assets + rooms Worker, OIDC auth, no synthetic identity) and a headless
  Chromium that loads the app and the viewer under the _headers CSP. Fails on any console
  error/warning, page error, CSP violation or failed request. Needs dist-staging (bun run build:staging).
*/
import { chromium } from "@playwright/test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const port = process.env["PORT"] ?? "4190";
const base = `http://127.0.0.1:${port}`;
const server = Bun.spawn(
  [
    "bunx",
    "wrangler",
    "dev",
    "-c",
    "rooms/wrangler.staging.jsonc",
    "--port",
    port,
    "--ip",
    "127.0.0.1",
    "--persist-to",
    join(root, ".wrangler", "staging-smoke"),
    "--var",
    "AUTH_CLIENT_ID:smoke-client",
    "--var",
    `ALLOWED_ORIGINS:${base}`,
  ],
  {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  },
);
const problems: string[] = [];
try {
  for (let i = 0; ; i++) {
    if (
      await fetch(`${base}/favicon.svg`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (i > 120) throw new Error("wrangler dev did not start");
    await Bun.sleep(500);
  }
  const browser = await chromium.launch();
  const page = await browser.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning")
      problems.push(`console ${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("requestfailed", (r) => problems.push(`requestfailed: ${r.url()}`));
  await page.goto(`${base}/`);
  await page.getByTestId("connect-open").click();
  await page.getByTestId("connect-screen").waitFor();
  await page.getByTestId("connect-signin").waitFor(); // client id compiled in
  await page.goto(`${base}/viewer`);
  await page.waitForLoadState("networkidle");
  const csp = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
  if (
    !csp.includes("wss://meowquiz-rooms-staging.alxnko.workers.dev") ||
    !csp.includes("https://auth.alxnko.dev")
  )
    problems.push(`staging CSP not applied: ${csp}`);
  const api = (await fetch(`${base}/api/rooms/mine`)).status;
  if (api !== 401) problems.push(`/api/rooms/mine -> ${api}, want 401`);
  await browser.close();
} finally {
  server.kill();
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("staging smoke: no console/CSP errors; CSP applied; /api/rooms/mine 401");
