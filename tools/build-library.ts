/*
  Test-only build of the web app WITH the cloud library UI and the connected entry points (VITE_MQ_LIBRARY=1, VITE_MQ_CONNECTED=1), written to
  dist-library/ for the library Playwright journey. A normal `bun run build` never contains it.
*/
import { join } from "node:path";
import { writeWorker } from "./gen-sw";

const root = join(import.meta.dir, "..");
const out = join(root, "dist-library");
const build = Bun.spawnSync(["bunx", "vp", "build", "--outDir", out, "--emptyOutDir"], {
  cwd: root,
  env: { ...process.env, VITE_MQ_LIBRARY: "1", VITE_MQ_PUBLIC: "1", VITE_MQ_CONNECTED: "1" },
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
console.log(writeWorker(out));
