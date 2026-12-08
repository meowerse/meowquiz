import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...values]) => [name as string, values]),
  );
}

const web = directives(
  /Content-Security-Policy:\s*(.+)/.exec(
    readFileSync(join(root, "public/_headers"), "utf8"),
  )?.[1] ?? "",
);
const config = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")) as {
  app: { security: { csp: string | null } };
};
const desktopPolicy = config.app.security.csp;

test("the desktop app ships a CSP (null would disable it)", () => {
  expect(typeof desktopPolicy).toBe("string");
});

const desktop = directives(desktopPolicy ?? "");

test("desktop CSP has no eval, no inline and no remote origin", () => {
  for (const [name, values] of desktop) {
    for (const value of values) {
      expect(value, `${name} ${value}`).not.toMatch(
        /unsafe-eval|unsafe-inline|wasm-unsafe-eval|\*/,
      );
      // The only non-local origin is Tauri's own IPC endpoint on Windows.
      if (/^https?:/.test(value)) expect(value).toBe("http://ipc.localhost");
    }
  }
  expect(desktop.get("object-src")).toEqual(["'none'"]);
  expect(desktop.get("default-src")).toEqual(["'self'"]);
});

test("desktop CSP equals the web CSP, which e2e proves covers everything the app loads", () => {
  const expected = new Map(web);
  expected.delete("frame-ancestors"); // only meaningful as an HTTP header
  expected.set("connect-src", ["'self'", "ipc:", "http://ipc.localhost"]);
  expect(Object.fromEntries(desktop)).toEqual(Object.fromEntries(expected));
});
