/*
  Test-only build of the web app WITH the synthetic sign-in compiled in (VITE_MQ_SYNTHETIC=1),
  written to dist-connected/ for the connected Playwright journeys. A normal `bun run build`
  never contains the synthetic path (checked by tools/no-synthetic.test.ts).
*/
import { join } from "node:path";
import { writeWorker } from "./gen-sw";

const root = join(import.meta.dir, "..");
const out = join(root, "dist-connected");
const build = Bun.spawnSync(["bunx", "vp", "build", "--outDir", out, "--emptyOutDir"], {
  cwd: root,
  env: { ...process.env, VITE_MQ_ARENA: "1", VITE_MQ_SYNTHETIC: "1", VITE_MQ_CONNECTED: "1" },
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
console.log(writeWorker(out));
