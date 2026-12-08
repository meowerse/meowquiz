/*
  Build guard: the normal production bundle must not contain the synthetic sign-in
  (dev/test identities). Run after `vp build`; dist-connected (the e2e build) is not scanned.
*/
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const dist = join(import.meta.dir, "../dist");
if (!existsSync(dist)) {
  console.log("no-synthetic guard: no dist/ to scan");
  process.exit(0);
}
// Connected mode is compiled out unless VITE_MQ_CONNECTED=1 (staging builds legitimately carry it).
const connectedOff = process.env["VITE_MQ_CONNECTED"] !== "1";
const hits: string[] = [];
const walk = (dir: string): void => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.(js|html|css)$/.test(entry)) {
      const text = readFileSync(full, "utf8");
      if (
        /synthetic/i.test(text) ||
        (connectedOff && /\/api\/rooms|auth\.alxnko\.dev/.test(text))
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
console.log("no-synthetic guard: dist/ contains no synthetic sign-in");
