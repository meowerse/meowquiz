/*
  Test-only: runs the rooms Worker and the synthetic-auth app build on ONE origin
  (rooms/wrangler.e2e.jsonc, workerd via wrangler dev), like production's quiz.alxnko.dev/api/*.
  Synthetic identities exist only here, passed with --var; no committed config enables them.
*/
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const port = process.env["PORT"] ?? "4180";
const persist = join(root, ".wrangler", "connected-e2e");
rmSync(persist, { recursive: true, force: true });
mkdirSync(persist, { recursive: true });

const child = Bun.spawn(
  [
    "bunx",
    "wrangler",
    "dev",
    "-c",
    "rooms/wrangler.e2e.jsonc",
    "--port",
    port,
    "--ip",
    "127.0.0.1",
    "--persist-to",
    persist,
    "--var",
    "ENVIRONMENT:test",
    "--var",
    "ROOM_AUTH:synthetic",
  ],
  {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" },
  },
);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    child.kill();
    void child.exited.then(() => process.exit(0));
  });
}
process.exit((await child.exited) ?? 1);
