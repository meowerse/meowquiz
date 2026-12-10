import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STAGING_ORIGIN, stagingHeaders } from "./build-staging";

const prod = readFileSync(join(import.meta.dir, "../public/_headers"), "utf8");

test("staging CSP swaps only the room socket host; auth origin stays", () => {
  const out = stagingHeaders(prod, STAGING_ORIGIN);
  expect(out).toContain("wss://meowquiz-rooms-staging.alxnko.workers.dev");
  expect(out).not.toContain("quiz.alxnko.dev");
  expect(out).toContain("https://auth.alxnko.dev");
});

test("production CSP carries no staging origin", () => {
  expect(prod).not.toContain("workers.dev");
});

test("throws when the production socket is missing", () => {
  expect(() => stagingHeaders("x", STAGING_ORIGIN)).toThrow();
});

test("STAGING_ORIGIN override must be https on our own hosts", () => {
  for (const bad of [
    "http://a.alxnko.dev",
    "https://evil.com",
    "https://alxnko.dev.evil.com",
    "https://notalxnko.dev",
  ])
    expect(() => stagingHeaders(prod, bad)).toThrow();
  expect(stagingHeaders(prod, "https://x.alxnko.dev")).toContain("wss://x.alxnko.dev");
});
