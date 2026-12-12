import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTE_TABLE } from "../src/ui/routes";

// Guard: `public/_redirects` (the production SPA fallback) covers exactly the in-app routes.
const rules = readFileSync(join(import.meta.dir, "../public/_redirects"), "utf8")
  .split("\n")
  .map((line) => line.trim().split(/\s+/))
  .filter(([from]) => from && !from.startsWith("#"))
  .map(([from = "", to = "", status = ""]) => ({
    to,
    status,
    pattern: new RegExp(`^${from.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".+")}$`),
  }));
const rewritten = (path: string): boolean => rules.some((rule) => rule.pattern.test(path));

test("every in-app route is rewritten to the shell, except home and the dedicated remote entry", () => {
  for (const { name, pattern } of ROUTE_TABLE) {
    if (name === "home" || name === "remote") continue;
    expect(rewritten(pattern.replace(":ref", "abc12"))).toBe(true);
  }
});

test("the fallback is never a catch-all: API, OAuth callbacks, assets and look-alikes still 404", () => {
  for (const path of [
    "/api/auth/callback",
    "/api/library/changes",
    "/api/rooms",
    "/assets/missing.js",
    "/sw.js",
    "/editor",
    "/playlist",
    "/library.js",
    "/nope",
  ])
    expect(rewritten(path)).toBe(false);
  expect(rules.every((rule) => rule.status === "200" && rule.to === "/")).toBe(true);
});
