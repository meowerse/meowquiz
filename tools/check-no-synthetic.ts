/*
  Build guard, run after `vp build`. Both targets scan dist/ and forbid the synthetic sign-in (it exists
  only in the connected e2e build, dist-connected, which is not scanned).
  `--target offline` (default; `bun run build`, the e2e and desktop build): connected mode is OFF, so no
  rooms, Auth or library strings may ship either.
  `--target production` (`bun run build:production`, the ONE production build): connected mode and the
  library UI are legitimately on; only the synthetic identity is forbidden.
  The target is an explicit argument, never read from the environment, so it cannot be weakened by a
  stray env var.
*/
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const flag = process.argv.indexOf("--target");
const target = flag === -1 ? "offline" : process.argv[flag + 1];
if (target !== "offline" && target !== "production") {
  console.error(`no-synthetic guard: unknown --target ${String(target)}`);
  process.exit(2);
}
const folder = "dist";
const dist = join(import.meta.dir, "..", folder);
if (!existsSync(dist)) {
  console.log(`no-synthetic guard: no ${folder}/ to scan`);
  process.exit(0);
}
const connectedOff = target === "offline";
const hits: string[] = [];
const walk = (dir: string): void => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.(js|html|css)$/.test(entry)) {
      const text = readFileSync(full, "utf8");
      if (
        /synthetic/i.test(text) ||
        (connectedOff && /\/api\/rooms|auth\.alxnko\.dev|\/api\/library|\/api\/auth/.test(text))
      ) {
        hits.push(full);
      }
    }
  }
};
walk(dist);
if (hits.length > 0) {
  console.error(`SYNTHETIC identity or connected-mode code shipped in: ${hits.join(", ")}`);
  process.exit(1);
}
console.log(`no-synthetic guard (${target}): ${folder}/ is clean`);
