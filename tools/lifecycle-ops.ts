/**
 * Operator tool for the library's Auth-lifecycle jobs (owner-only: it runs `wrangler d1 execute`, so it needs
 * the Cloudflare credentials of the account). Output is counts and ages only: no sub, no secret, no token.
 *
 *   bun tools/lifecycle-ops.ts status            # open purge / revoke jobs, failing, parked, oldest created_at (ms)
 *   bun tools/lifecycle-ops.ts requeue           # make every open job due now and restart its failure streak
 *   add --local to target the local D1 instead of --remote
 */
import { COUNTS_SQL, REQUEUE_SQL } from "../library/lifecycle/jobs";

const [cmd, ...flags] = process.argv.slice(2);
const sql = cmd === "status" ? [COUNTS_SQL] : cmd === "requeue" ? REQUEUE_SQL : null;
if (!sql) {
  process.stderr.write("usage: bun tools/lifecycle-ops.ts status|requeue [--local]\n");
  process.exit(2);
}
const where = flags.includes("--local") ? "--local" : "--remote";
for (const q of sql) {
  const run = Bun.spawnSync(
    [
      "bunx",
      "wrangler",
      "d1",
      "execute",
      "meowquiz-library",
      "-c",
      "library/wrangler.jsonc",
      where,
      "--command",
      q,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (run.exitCode !== 0) process.exit(run.exitCode);
}
