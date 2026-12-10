import { expect, test } from "bun:test";
import { parseTarget } from "./check-no-synthetic";

test("--target defaults to production and accepts the two known targets", () => {
  expect(parseTarget([])).toBe("production");
  expect(parseTarget(["--target", "staging"])).toBe("staging");
  expect(parseTarget(["--target", "production"])).toBe("production");
});

test("unknown or missing --target value fails closed", () => {
  expect(() => parseTarget(["--target", "prod"])).toThrow();
  expect(() => parseTarget(["--target"])).toThrow();
});
