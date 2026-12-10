/*
  Build guard, run after `vp build`. `--target production` (default) scans dist/: no synthetic
  sign-in and no connected-mode strings. `--target staging` scans dist-staging/ (connected mode is
  legitimately on): synthetic sign-in is still forbidden. dist-connected (the e2e build) is not scanned.
  The target is an explicit argument, never read from the environment, so it cannot be weakened by a stray env var.
*/
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Fails closed: a missing value or anything but production|staging throws. */
export function parseTarget(argv: string[]): "production" | "staging" {
  const flag = argv.indexOf("--target");
  const target = flag === -1 ? "production" : argv[flag + 1];
  if (target !== "production" && target !== "staging")
    throw new Error(`no-synthetic guard: unknown --target ${String(target)}`);
  return target;
}

if (import.meta.main) {
  let target: ReturnType<typeof parseTarget>;
  try {
    target = parseTarget(process.argv);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const folder = target === "staging" ? "dist-staging" : "dist";
  const dist = join(import.meta.dir, "..", folder);
  if (!existsSync(dist)) {
    console.log(`no-synthetic guard: no ${folder}/ to scan`);
    process.exit(0);
  }
  const connectedOff = target === "production";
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
}
