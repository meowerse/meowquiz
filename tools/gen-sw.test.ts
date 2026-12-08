import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFiles, renderWorker, versionOf } from "./gen-sw";

test("lists nested files, never the worker or _headers", () => {
  const dist = mkdtempSync(join(tmpdir(), "mq-sw-"));
  mkdirSync(join(dist, "assets"));
  for (const f of ["index.html", "sw.js", "_headers", "assets/a.js"])
    writeFileSync(join(dist, f), "x");
  expect(listFiles(dist)).toEqual(["/assets/a.js", "/index.html"]);
});

test("version changes with content and path", () => {
  const a = versionOf([{ path: "/a", bytes: new Uint8Array([1]) }]);
  expect(versionOf([{ path: "/a", bytes: new Uint8Array([1]) }])).toBe(a);
  expect(versionOf([{ path: "/a", bytes: new Uint8Array([2]) }])).not.toBe(a);
  expect(versionOf([{ path: "/b", bytes: new Uint8Array([1]) }])).not.toBe(a);
});

test("worker embeds cache name and file list and parses", () => {
  const js = renderWorker(["/index.html"], "abc");
  expect(js).toContain('"meowquiz-abc"');
  expect(js).toContain('["/index.html"]');
  expect(js).not.toContain("skipWaiting(");
  expect(() => new Function(js)).not.toThrow();
});
