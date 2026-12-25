import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  createBuildInfo,
  evaluateWebVerdict,
  hashDirectory,
  inventoryFromReport,
  validateInventoryShape,
  validateResults,
  verifyBuildInfo,
  type ChangesOutputs,
  type Inventory,
  type WebJobResults,
} from "./ci-inventory";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface FixtureTest {
  id: string;
  file: string;
  title: string;
  project?: string;
  expectedStatus?: string;
  status?: string;
  results?: { status: string }[];
  nested?: string;
}

function listReport(tests: FixtureTest[]): unknown {
  const byFile = new Map<string, FixtureTest[]>();
  for (const entry of tests) {
    const list = byFile.get(entry.file) ?? [];
    list.push(entry);
    byFile.set(entry.file, list);
  }
  const suites = [...byFile.entries()].map(([file, entries]) => ({
    title: file,
    file,
    specs: entries.map((entry) => ({
      id: entry.id,
      file,
      title: entry.title,
      tests: [
        {
          projectName: entry.project ?? "chromium",
          expectedStatus: entry.expectedStatus ?? "passed",
          status: "skipped",
          annotations: [],
          results: [],
        },
      ],
    })),
  }));
  return { config: {}, suites, errors: [], stats: {} };
}

function actualReport(tests: FixtureTest[], stats?: Record<string, number>): unknown {
  const byFile = new Map<string, FixtureTest[]>();
  for (const entry of tests) {
    const list = byFile.get(entry.file) ?? [];
    list.push(entry);
    byFile.set(entry.file, list);
  }
  const suites = [...byFile.entries()].map(([file, entries]) => ({
    title: file,
    file,
    specs: entries.map((entry) => {
      const expectedStatus = entry.expectedStatus ?? "passed";
      const defaultStatus = expectedStatus === "skipped" ? "skipped" : "expected";
      const defaultResults = [{ status: expectedStatus === "skipped" ? "skipped" : "passed" }];
      return {
        id: entry.id,
        file,
        title: entry.title,
        tests: [
          {
            projectName: entry.project ?? "chromium",
            expectedStatus,
            status: entry.status ?? defaultStatus,
            annotations: [],
            results: entry.results ?? defaultResults,
          },
        ],
      };
    }),
  }));
  const resolvedStatus = (entry: FixtureTest): string =>
    entry.status ?? ((entry.expectedStatus ?? "passed") === "skipped" ? "skipped" : "expected");
  const passed = tests.filter((entry) => resolvedStatus(entry) === "expected").length;
  const skipped = tests.filter((entry) => resolvedStatus(entry) === "skipped").length;
  return {
    config: {},
    suites,
    errors: [],
    stats: stats ?? {
      expected: passed,
      skipped,
      unexpected: 0,
      flaky: 0,
    },
  };
}

const fixtureTests: FixtureTest[] = [
  { id: "a", file: "a.spec.ts", title: "passes" },
  { id: "b", file: "a.spec.ts", title: "skips", expectedStatus: "skipped" },
  { id: "c", file: "b.spec.ts", title: "other", project: "firefox" },
];

function fixtureInventory(): Inventory {
  return inventoryFromReport(listReport(fixtureTests), "fixture");
}

const passingOutputs: ChangesOutputs = { check: "true", web: "true", e2e: "true" };
const passingResults: WebJobResults = {
  changes: "success",
  "web-build": "success",
  "web-test": "success",
  "web-e2e": "success",
  "web-e2e-library": "success",
  "web-e2e-connected": "success",
  "web-e2e-report": "success",
};

describe("inventory", () => {
  test("builds deterministic per-file, project, skip and total counts", () => {
    const inventory = fixtureInventory();
    expect(inventory.schema).toBe(1);
    expect(inventory.total).toBe(3);
    expect(inventory.skipped).toBe(1);
    expect(inventory.files).toEqual({ "a.spec.ts": 2, "b.spec.ts": 1 });
    expect(inventory.projects).toEqual({ chromium: 2, firefox: 1 });
    expect(inventory.tests.map((entry) => entry.id)).toEqual([
      "chromium:a",
      "chromium:b",
      "firefox:c",
    ]);
    expect(validateInventoryShape(inventory)).toEqual([]);
  });

  test("collects nested describe titles and projects from list reports", () => {
    const report = {
      suites: [
        {
          title: "nested.spec.ts",
          file: "nested.spec.ts",
          specs: [{ id: "top", file: "nested.spec.ts", title: "top", tests: [] }],
          suites: [
            {
              title: "describe",
              specs: [
                {
                  id: "inner",
                  file: "nested.spec.ts",
                  title: "inner",
                  tests: [
                    { projectName: "chromium", expectedStatus: "passed", results: [] },
                    { projectName: "firefox", expectedStatus: "skipped", results: [] },
                  ],
                },
              ],
            },
          ],
        },
      ],
      errors: [],
    };
    const inventory = inventoryFromReport(report, "nested");
    expect(inventory.total).toBe(2);
    expect(inventory.skipped).toBe(1);
    expect(inventory.projects).toEqual({ chromium: 1, firefox: 1 });
    expect(inventory.tests[0]).toMatchObject({
      id: "chromium:inner",
      title: "describe > inner",
      expectedStatus: "passed",
    });
    expect(inventory.tests[1]).toMatchObject({
      id: "firefox:inner",
      title: "describe > inner",
      expectedStatus: "skipped",
    });
  });

  test("rejects duplicate identities, non-empty list errors and empty suites", () => {
    expect(() =>
      inventoryFromReport(
        listReport([
          { id: "same", file: "a.spec.ts", title: "one" },
          { id: "same", file: "a.spec.ts", title: "two" },
        ]),
        "dup",
      ),
    ).toThrow("duplicate test identity");
    expect(() =>
      inventoryFromReport({ suites: [], errors: [{ message: "parse failed" }] }, "broken"),
    ).toThrow("Playwright list report has errors");
    expect(() => inventoryFromReport({ suites: [], errors: [] }, "empty")).toThrow(
      "listed zero tests",
    );
  });

  test.each([
    [
      "empty tests",
      (inv: Inventory) => ({ ...inv, total: 0, skipped: 0, tests: [], files: {}, projects: {} }),
      "at least one test",
    ],
    ["total mismatch", (inv: Inventory) => ({ ...inv, total: 99 }), "does not match tests length"],
    ["skipped mismatch", (inv: Inventory) => ({ ...inv, skipped: 0 }), "does not match skipped"],
    [
      "duplicate id",
      (inv: Inventory) => {
        const first = inv.tests[0];
        if (!first) throw new Error("fixture missing first test");
        return {
          ...inv,
          total: 4,
          files: { ...inv.files, "a.spec.ts": 3 },
          tests: [...inv.tests, { ...first, title: "copy" }],
        };
      },
      "duplicate inventory test id",
    ],
    [
      "file count",
      (inv: Inventory) => ({ ...inv, files: { ...inv.files, "a.spec.ts": 9 } }),
      "files count for a.spec.ts",
    ],
    [
      "bad expected status",
      (inv: Inventory) => ({
        ...inv,
        tests: inv.tests.map((entry, index) =>
          index === 0 ? { ...entry, expectedStatus: "other" } : entry,
        ),
      }),
      "unsupported expectedStatus",
    ],
  ])("shape validation rejects %s", (_name, mutate, expectedError) => {
    const errors = validateInventoryShape(mutate(fixtureInventory()));
    expect(errors.join("\n")).toContain(expectedError);
  });
});

describe("result validation", () => {
  test("accepts exact identities including inventory-declared skips", () => {
    const result = validateResults(fixtureInventory(), actualReport(fixtureTests));
    expect(result).toMatchObject({
      ok: true,
      errors: [],
      summary: {
        suite: "fixture",
        expected: 3,
        actual: 3,
        resultEntries: 3,
        passed: 2,
        skipped: 1,
        failed: 0,
        files: 2,
      },
    });
  });

  test("rejects unexpected skips when inventory expects execution", () => {
    const tests = fixtureTests.map((entry) =>
      entry.id === "a" ? { ...entry, status: "skipped", results: [{ status: "skipped" }] } : entry,
    );
    const result = validateResults(fixtureInventory(), actualReport(tests));
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("unexpected skip: chromium:a");
  });

  test("rejects a skipped inventory test that executed", () => {
    const tests = fixtureTests.map((entry) =>
      entry.id === "b" ? { ...entry, status: "expected", results: [{ status: "passed" }] } : entry,
    );
    const result = validateResults(fixtureInventory(), actualReport(tests));
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("expected skip but got status=expected");
  });

  test("rejects missing, extra and duplicate test identities", () => {
    const missing = validateResults(
      fixtureInventory(),
      actualReport(fixtureTests.filter((entry) => entry.id !== "c")),
    );
    expect(missing.ok).toBe(false);
    expect(missing.errors.join("\n")).toContain("missing test result: firefox:c");
    expect(missing.errors.join("\n")).toContain("total mismatch");

    const extra = validateResults(
      fixtureInventory(),
      actualReport([...fixtureTests, { id: "d", file: "c.spec.ts", title: "extra" }]),
    );
    expect(extra.ok).toBe(false);
    expect(extra.errors.join("\n")).toContain("unexpected test result: chromium:d");

    const duplicate = validateResults(
      fixtureInventory(),
      actualReport([...fixtureTests, { id: "a", file: "a.spec.ts", title: "passes" }]),
    );
    expect(duplicate.ok).toBe(false);
    expect(duplicate.errors.join("\n")).toContain("duplicate test result identity: chromium:a");
    expect(duplicate.errors.join("\n")).toContain("total mismatch");
  });

  test("rejects identity mismatches and failed or result-less tests", () => {
    const mismatchTests = fixtureTests.map((entry) =>
      entry.id === "a" ? { ...entry, title: "renamed" } : entry,
    );
    const mismatch = validateResults(fixtureInventory(), actualReport(mismatchTests));
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors.join("\n")).toContain("test identity mismatch for chromium:a");

    const failedTests = fixtureTests.map((entry) =>
      entry.id === "a"
        ? { ...entry, status: "unexpected", results: [{ status: "failed" }] }
        : entry,
    );
    const failed = validateResults(
      fixtureInventory(),
      actualReport(failedTests, { expected: 1, skipped: 1, unexpected: 1, flaky: 0 }),
    );
    expect(failed.ok).toBe(false);
    expect(failed.errors.join("\n")).toContain("test did not pass");
    expect(failed.errors.join("\n")).toContain("non-passed result");
    expect(failed.errors.join("\n")).toContain("stats.unexpected is 1");

    const resultless = fixtureTests.map((entry) =>
      entry.id === "a" ? { ...entry, results: [] } : entry,
    );
    const noResults = validateResults(fixtureInventory(), actualReport(resultless));
    expect(noResults.ok).toBe(false);
    expect(noResults.errors.join("\n")).toContain(
      "expected exactly one result item, got 0: chromium:a",
    );

    const extraResult = fixtureTests.map((entry) =>
      entry.id === "a"
        ? { ...entry, results: [{ status: "passed" }, { status: "passed" }] }
        : entry,
    );
    const duplicatedResults = validateResults(fixtureInventory(), actualReport(extraResult));
    expect(duplicatedResults.ok).toBe(false);
    expect(duplicatedResults.errors.join("\n")).toContain(
      "expected exactly one result item, got 2: chromium:a",
    );
  });

  test("rejects report errors and stat drift", () => {
    const report = actualReport(fixtureTests, {
      expected: 3,
      skipped: 0,
      unexpected: 0,
      flaky: 0,
    }) as Record<string, unknown>;
    report["errors"] = [{ message: "worker crashed" }];
    const result = validateResults(fixtureInventory(), report);
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("report error: worker crashed");
    expect(result.errors.join("\n")).toContain("stats.skipped 0");
  });
});

test("accepts expected failures (test.fail) with failed results and rejects bad stats", () => {
  const expectedFailures = fixtureTests.map((entry) =>
    entry.id === "a"
      ? { ...entry, expectedStatus: "failed", status: "expected", results: [{ status: "failed" }] }
      : entry,
  );
  const inventory = inventoryFromReport(listReport(expectedFailures), "expected-failure");
  const ok = validateResults(inventory, actualReport(expectedFailures));
  expect(ok.ok, ok.errors.join("\n")).toBe(true);

  const missingStatsReport = actualReport(fixtureTests) as { stats?: unknown };
  delete missingStatsReport.stats;
  const missingStats = validateResults(fixtureInventory(), missingStatsReport);
  expect(missingStats.ok).toBe(false);
  expect(missingStats.errors.join("\n")).toContain("report stats missing");

  const badStats = validateResults(
    fixtureInventory(),
    actualReport(fixtureTests, { expected: 2, skipped: 1, unexpected: 0 }),
  );
  expect(badStats.ok).toBe(false);
  expect(badStats.errors.join("\n")).toContain("report stats.flaky missing or not an integer");
});

describe("build artifact verification", () => {
  test("hashes a directory deterministically and detects tampering or wrong HEAD", () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-ci-inventory-"));
    try {
      mkdirSync(join(dir, "dist", "assets"), { recursive: true });
      writeFileSync(join(dir, "dist", "index.html"), "<html>ok</html>");
      writeFileSync(join(dir, "dist", "assets", "app.js"), "console.log(1)");
      const dist = join(dir, "dist");
      const first = hashDirectory(dist);
      const second = hashDirectory(dist);
      expect(first).toEqual(second);
      expect(first.fileCount).toBe(2);
      expect(first.hash).toMatch(/^[0-9a-f]{64}$/);

      const info = createBuildInfo(dist, "0123456789abcdef");
      expect(verifyBuildInfo(dist, info, "0123456789abcdef")).toEqual([]);
      expect(verifyBuildInfo(dist, info, "fedcba9876543210").join("\n")).toContain(
        "does not match checked-out HEAD",
      );

      writeFileSync(join(dist, "assets", "app.js"), "console.log(2)");
      expect(verifyBuildInfo(dist, info, "0123456789abcdef").join("\n")).toContain("hash mismatch");

      const empty = join(dir, "empty");
      mkdirSync(empty);
      expect(() => createBuildInfo(empty, "0123456789abcdef")).toThrow("empty");
      expect(() => hashDirectory(join(dir, "missing"))).toThrow("does not exist");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("web verdict", () => {
  test("passes when required jobs succeeded and excluded jobs skipped", () => {
    const full = evaluateWebVerdict(passingOutputs, passingResults);
    expect(full.ok).toBe(true);
    expect(full.expected).toEqual({
      "web-build": "success",
      "web-test": "success",
      "web-e2e": "success",
      "web-e2e-library": "success",
      "web-e2e-connected": "success",
      "web-e2e-report": "success",
    });
    expect(full.line).toContain("web verdict: ok");

    const e2eOff = evaluateWebVerdict(
      { check: "true", web: "true", e2e: "false" },
      {
        ...passingResults,
        "web-e2e": "skipped",
        "web-e2e-library": "skipped",
        "web-e2e-connected": "skipped",
        "web-e2e-report": "skipped",
      },
    );
    expect(e2eOff.ok).toBe(true);

    const docsOnly = evaluateWebVerdict(
      { check: "true", web: "false", e2e: "false" },
      {
        ...passingResults,
        "web-test": "skipped",
        "web-e2e": "skipped",
        "web-e2e-library": "skipped",
        "web-e2e-connected": "skipped",
        "web-e2e-report": "skipped",
      },
    );
    expect(docsOnly.ok).toBe(true);

    const rustOnly = evaluateWebVerdict(
      { check: "false", web: "false", e2e: "false" },
      {
        ...passingResults,
        "web-build": "skipped",
        "web-test": "skipped",
        "web-e2e": "skipped",
        "web-e2e-library": "skipped",
        "web-e2e-connected": "skipped",
        "web-e2e-report": "skipped",
      },
    );
    expect(rustOnly.ok).toBe(true);
  });

  test.each([
    [
      "required build skipped",
      passingResults,
      { "web-build": "skipped" },
      "web-build: expected success",
    ],
    [
      "required test skipped",
      passingResults,
      { "web-test": "skipped" },
      "web-test: expected success",
    ],
    ["required e2e skipped", passingResults, { "web-e2e": "skipped" }, "web-e2e: expected success"],
    [
      "required report skipped",
      passingResults,
      { "web-e2e-report": "skipped" },
      "web-e2e-report: expected success",
    ],
    ["required e2e failed", passingResults, { "web-e2e": "failure" }, "got failure"],
    [
      "required library cancelled",
      passingResults,
      { "web-e2e-library": "cancelled" },
      "got cancelled",
    ],
    [
      "required connected failed",
      passingResults,
      { "web-e2e-connected": "failure" },
      "got failure",
    ],
  ])("fails on %s", (_name, base, override, message) => {
    const verdict = evaluateWebVerdict(passingOutputs, { ...base, ...override } as WebJobResults);
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.join("\n")).toContain(message);
  });

  test("fails when an excluded job unexpectedly succeeds", () => {
    const verdict = evaluateWebVerdict(
      { check: "true", web: "true", e2e: "false" },
      {
        ...passingResults,
        "web-e2e": "success",
        "web-e2e-library": "skipped",
        "web-e2e-connected": "skipped",
        "web-e2e-report": "skipped",
      },
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.join("\n")).toContain(
      "web-e2e: expected skipped (e2e=false), got success",
    );
  });

  test("requires changes job success and valid monotonic outputs", () => {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      const verdict = evaluateWebVerdict(passingOutputs, { ...passingResults, changes: result });
      expect(verdict.ok).toBe(false);
      expect(verdict.errors.join("\n")).toContain("changes job must succeed");
    }
    for (const bad of ["", "yes", "TRUE", "1"]) {
      const verdict = evaluateWebVerdict(
        { check: bad, web: bad, e2e: bad },
        {
          ...passingResults,
          "web-build": "skipped",
          "web-test": "skipped",
          "web-e2e": "skipped",
          "web-e2e-library": "skipped",
          "web-e2e-connected": "skipped",
          "web-e2e-report": "skipped",
        },
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.errors.join("\n")).toContain("changes output check is invalid");
    }
    const inconsistent = evaluateWebVerdict(
      { check: "false", web: "true", e2e: "false" },
      {
        ...passingResults,
        "web-build": "skipped",
        "web-e2e": "skipped",
        "web-e2e-library": "skipped",
        "web-e2e-connected": "skipped",
        "web-e2e-report": "skipped",
      },
    );
    expect(inconsistent.ok).toBe(false);
    expect(inconsistent.errors.join("\n")).toContain("web=true requires check=true");
    const e2eWithoutWeb = evaluateWebVerdict(
      { check: "true", web: "false", e2e: "true" },
      {
        ...passingResults,
        "web-test": "skipped",
        "web-e2e": "skipped",
        "web-e2e-library": "skipped",
        "web-e2e-connected": "skipped",
        "web-e2e-report": "skipped",
      },
    );
    expect(e2eWithoutWeb.ok).toBe(false);
    expect(e2eWithoutWeb.errors.join("\n")).toContain("e2e=true requires web=true");
  });
});

describe("current repository suites", () => {
  const root = join(import.meta.dir, "..");
  const expected = {
    offline: { total: 281, files: 39, skipped: 0 },
    connected: { total: 54, files: 10, skipped: 4 },
    library: { total: 35, files: 14, skipped: 9 },
    "library-text": { total: 9, files: 3, skipped: 0 },
  } as const;

  test("match the checked-in expectations via playwright --list", () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-ci-inventory-real-"));
    try {
      for (const [suite, counts] of Object.entries(expected)) {
        const out = join(dir, `${suite}.json`);
        const result = spawnSync(
          "bun",
          [join(import.meta.dir, "ci-inventory.ts"), "write", "--suite", suite, "--out", out],
          { cwd: root, encoding: "utf8", env: process.env },
        );
        if (result.status !== 0) {
          throw new Error(
            `inventory write failed for ${suite}: ${result.stderr}\n${result.stdout}`,
          );
        }
        const inventory = JSON.parse(readFileSync(out, "utf8")) as Inventory;
        expect(validateInventoryShape(inventory)).toEqual([]);
        expect({
          total: inventory.total,
          files: Object.keys(inventory.files).length,
          skipped: inventory.skipped,
        }).toEqual(counts);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
