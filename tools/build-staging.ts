/*
  Staging build: the connected app (VITE_MQ_CONNECTED=1, real OIDC sign-in, NEVER synthetic) into
  dist-staging/, served by the staging Worker (rooms/wrangler.staging.jsonc) on one origin.
  Needs VITE_MQ_OIDC_CLIENT_ID (public id, from env, never committed). The CSP in dist-staging/_headers
  names the staging origin's wss socket instead of production's; public/_headers is not touched.
*/
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeWorker } from "./gen-sw";

export const STAGING_ORIGIN = "https://meowquiz-rooms-staging.alxnko.workers.dev";
const PROD_SOCKET = "wss://quiz.alxnko.dev";

/** Swaps production's room socket for the staging one; throws if the CSP no longer has it. */
export function stagingHeaders(headers: string, origin: string): string {
  if (!headers.includes(PROD_SOCKET)) throw new Error(`_headers has no ${PROD_SOCKET} to replace`);
  const u = new URL(origin);
  // Env override must stay on our own hosts, over https.
  if (u.protocol !== "https:" || !/(^|\.)(workers\.dev|alxnko\.dev)$/.test(u.hostname))
    throw new Error(`STAGING_ORIGIN must be https on *.workers.dev or *.alxnko.dev: ${origin}`);
  return headers.replaceAll(PROD_SOCKET, `wss://${u.host}`);
}

if (import.meta.main) {
  const clientId = (process.env["VITE_MQ_OIDC_CLIENT_ID"] ?? "").trim();
  if (!clientId) {
    console.error("build-staging: VITE_MQ_OIDC_CLIENT_ID is empty; refusing to build");
    process.exit(1);
  }
  const root = join(import.meta.dir, "..");
  const out = join(root, "dist-staging");
  const env: Record<string, string | undefined> = {
    ...process.env,
    VITE_MQ_CONNECTED: "1",
    // Cloud library UI: staging only until the activation gate (docs/LIBRARY-DEPLOY.md).
    VITE_MQ_LIBRARY: "1",
    VITE_MQ_OIDC_CLIENT_ID: clientId,
  };
  delete env["VITE_MQ_SYNTHETIC"];
  const build = Bun.spawnSync(["bunx", "vp", "build", "--outDir", out, "--emptyOutDir"], {
    cwd: root,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
  const headers = join(out, "_headers");
  writeFileSync(
    headers,
    stagingHeaders(readFileSync(headers, "utf8"), process.env["STAGING_ORIGIN"] ?? STAGING_ORIGIN),
  );
  console.log(writeWorker(out)); // after the header rewrite: sw.js version hashes _headers
  const guard = Bun.spawnSync(["bun", "tools/check-no-synthetic.ts", "--target", "staging"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(guard.exitCode ?? 1);
}
