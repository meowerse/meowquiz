/*
  Test-only guest build: connected + Arena enabled, WITHOUT the synthetic sign-in and without a
  preview marker. Proves /arena?code= and /arena?viewer= open for a fresh browser in production
  gating (VITE_MQ_OPEN unset, VITE_MQ_SYNTHETIC unset), written to dist-arena-guest/.
*/
import { join } from "node:path";
import { writeWorker } from "./gen-sw";

const root = join(import.meta.dir, "..");
const out = join(root, "dist-arena-guest");
const build = Bun.spawnSync(["bunx", "vp", "build", "--outDir", out, "--emptyOutDir"], {
  cwd: root,
  env: {
    ...process.env,
    VITE_MQ_ARENA: "1",
    VITE_MQ_CONNECTED: "1",
    VITE_MQ_TEXT_ONLY: "1",
  },
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
console.log(writeWorker(out));
