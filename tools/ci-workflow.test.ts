import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const path = join(import.meta.dir, "../.github/workflows/ci.yml");
const text = readFileSync(path, "utf8");

test("ci workflow parses and every action is pinned to a full commit SHA", () => {
  const parsed = Bun.YAML.parse(text) as unknown;
  expect(typeof parsed).toBe("object");
  expect(parsed).not.toBeNull();
  const jobs = (parsed as { jobs?: Record<string, unknown> }).jobs ?? {};
  expect(Object.keys(jobs)).toContain("web-e2e-report");
  expect(Object.keys(jobs)).toContain("web");

  const uses = [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((match) => match[1] ?? "");
  expect(uses.length).toBeGreaterThan(0);
  for (const action of uses) {
    expect(action).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/);
  }
  expect(uses).toContain("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02");
  expect(uses).toContain("actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093");
  expect(text).not.toContain("continue-on-error");
  expect(text).not.toMatch(/\|\|\s*true/);
});

test("ci workflow shares the offline build, merges shard reports and verifies inventory", () => {
  expect(text).toContain("name: web-dist-${{ github.sha }}");
  expect(text).toContain("overwrite: true");
  expect(text).toContain("include-hidden-files: true");
  expect(text.match(/overwrite: true/g)?.length).toBe(2);
  expect(text).toContain("bun tools/ci-inventory.ts build-info");
  expect(text).toContain("bun tools/ci-inventory.ts verify-build");
  expect(text).toContain("--add-reporter=blob");
  expect(text).toContain("merge-reports --reporter=list,json");
  expect(text).toContain("bun tools/ci-inventory.ts validate");
  expect(text).toContain("bun tools/ci-inventory.ts verdict");
  expect(text).toContain("needs.changes.outputs.e2e == 'true'");
  const e2eJob = text.slice(text.indexOf("  web-e2e:"), text.indexOf("  web-e2e-report:"));
  expect(e2eJob).not.toContain("bun run build");
  expect(e2eJob).toContain("fail-fast: false");
});
