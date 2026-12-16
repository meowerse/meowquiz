import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSlot,
  AdmissionTimeoutError,
  parseArgs,
  type SlotLease,
} from "../scripts/verify-admission";

const ROOT = join(import.meta.dir, "..");
const tempDirs: string[] = [];
const leases: SlotLease[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mq-admission-"));
  tempDirs.push(dir);
  return dir;
}

function track(lease: SlotLease): SlotLease {
  leases.push(lease);
  return lease;
}

afterEach(() => {
  for (const lease of leases.splice(0)) lease.release();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("parseArgs resolves classes, slots, options and command", () => {
  const env = {
    MQ_ADMISSION_DIR: "/tmp/admission",
    MQ_ADMISSION_LIGHT_SLOTS: "3",
    MQ_ADMISSION_HEAVY_SLOTS: "1",
  };
  expect(parseArgs(["light", "--", "bun", "run", "check"], env)).toEqual({
    help: false,
    resourceClass: "light",
    slots: 3,
    timeoutMs: 1_800_000,
    staleMs: 43_200_000,
    dir: "/tmp/admission",
    command: ["bun", "run", "check"],
  });
  expect(
    parseArgs(["--timeout", "5", "heavy", "--stale=60", "--dir", "/tmp/y", "bun", "test"], env),
  ).toEqual({
    help: false,
    resourceClass: "heavy",
    slots: 1,
    timeoutMs: 5_000,
    staleMs: 60_000,
    dir: "/tmp/y",
    command: ["bun", "test"],
  });
  expect(parseArgs(["-h"], env)).toEqual({ help: true });
});

test("parseArgs rejects missing or malformed input", () => {
  const env = {};
  expect(() => parseArgs([], env)).toThrow("missing resource class");
  expect(() => parseArgs(["light"], env)).toThrow("missing command");
  expect(() => parseArgs(["light", "--timeout", "0", "true"], env)).toThrow("positive integer");
  expect(() => parseArgs(["fast", "true"], env)).toThrow("unknown option or resource class");
  expect(() => parseArgs(["light", "heavy", "true"], env)).toThrow("duplicate resource class");
  expect(() => parseArgs(["light", "true"], { MQ_ADMISSION_LIGHT_SLOTS: "nope" })).toThrow(
    "positive integer",
  );
});

test("heavy semaphore allows one owner and releases for the waiter", async () => {
  const dir = tempDir();
  const clock = Date.now();
  const first = track(
    await acquireSlot({
      dir,
      resourceClass: "heavy",
      slots: 1,
      timeoutMs: 1_000,
      staleMs: 60_000,
      now: () => clock,
      log: () => {},
    }),
  );
  expect(existsSync(first.path)).toBe(true);

  let secondAcquired = false;
  let resumeSleep: (() => void) | undefined;
  let markWaiting: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    markWaiting = resolve;
  });
  const pending = acquireSlot({
    dir,
    resourceClass: "heavy",
    slots: 1,
    timeoutMs: 1_000,
    staleMs: 60_000,
    now: () => clock,
    sleep: () => {
      markWaiting?.();
      return new Promise<void>((resolve) => {
        resumeSleep = resolve;
      });
    },
    log: () => {},
  }).then((lease) => {
    secondAcquired = true;
    return track(lease);
  });
  await waiting;
  expect(secondAcquired).toBe(false);
  expect(resumeSleep).toBeDefined();

  first.release();
  resumeSleep?.();
  const second = await pending;
  expect(existsSync(second.path)).toBe(true);
  second.release();
  expect(existsSync(second.path)).toBe(false);
});

test("bounded wait times out with AdmissionTimeoutError", async () => {
  const dir = tempDir();
  let clock = Date.now();
  track(
    await acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 500,
      staleMs: 60_000,
      now: () => clock,
      log: () => {},
    }),
  );
  await expect(
    acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 120,
      staleMs: 60_000,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      log: () => {},
    }),
  ).rejects.toBeInstanceOf(AdmissionTimeoutError);
});

test("reclaims a lock whose owner pid is gone", async () => {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "light-0.lock");
  writeFileSync(lock, JSON.stringify({ pid: 999_999, token: "dead", startedAt: Date.now() }));
  const logs: string[] = [];
  const lease = track(
    await acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 200,
      staleMs: 600_000,
      pidAlive: (pid) => pid !== 999_999,
      log: (message) => logs.push(message),
    }),
  );
  expect(lease.slot).toBe(0);
  expect(logs.some((line) => line.includes("reclaimed stale"))).toBe(true);
});

test("does not reclaim a lock held by a live pid", async () => {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "heavy-0.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live", startedAt: Date.now() }));
  let clock = Date.now();
  await expect(
    acquireSlot({
      dir,
      resourceClass: "heavy",
      slots: 1,
      timeoutMs: 120,
      staleMs: 60_000,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      log: () => {},
    }),
  ).rejects.toBeInstanceOf(AdmissionTimeoutError);
  expect(JSON.parse(readFileSync(lock, "utf8")).token).toBe("live");
});

test("reclaims a lock older than the stale timeout", async () => {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "heavy-0.lock");
  const startedAt = Date.now() - 10_000;
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "old", startedAt }));
  const old = new Date(startedAt);
  utimesSync(lock, old, old);
  const lease = track(
    await acquireSlot({
      dir,
      resourceClass: "heavy",
      slots: 1,
      timeoutMs: 200,
      staleMs: 1_000,
      log: () => {},
    }),
  );
  expect(lease.slot).toBe(0);
});

test("CLI propagates the command exit code and releases its lock", () => {
  const dir = tempDir();
  const result = spawnSync(
    process.execPath,
    [
      join(ROOT, "scripts/verify-admission.ts"),
      "light",
      "--dir",
      dir,
      process.execPath,
      "-e",
      "process.exit(7)",
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, MQ_ADMISSION_LIGHT_SLOTS: "1" },
    },
  );
  expect(result.status).toBe(7);
  expect(existsSync(join(dir, "light-0.lock"))).toBe(false);
});

test("CLI reports usage errors and help", () => {
  const bad = spawnSync(
    process.execPath,
    [join(ROOT, "scripts/verify-admission.ts"), "fast", "true"],
    { cwd: ROOT, encoding: "utf8" },
  );
  expect(bad.status).toBe(2);
  expect(bad.stderr).toContain("unknown option or resource class");

  const help = spawnSync(process.execPath, [join(ROOT, "scripts/verify-admission.ts"), "--help"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("Usage:");
});
