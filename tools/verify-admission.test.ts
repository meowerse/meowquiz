import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("MQ_ADMISSION_")) env[key] = value;
  }
  return { ...env, ...extra };
}

function runCliSync(
  args: string[],
  extraEnv: Record<string, string> = {},
  timeout = 15_000,
): ReturnType<typeof spawnSync> {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/verify-admission.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: cleanEnv(extraEnv),
    timeout,
  });
  expect(result.error).toBeUndefined();
  return result;
}

interface AsyncResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runCliAsync(args: string[], extraEnv: Record<string, string> = {}): Promise<AsyncResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "scripts/verify-admission.ts"), ...args], {
      cwd: ROOT,
      env: cleanEnv(extraEnv),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("close", (status, signal) => {
      clearTimeout(killTimer);
      resolve({ status, signal, stdout, stderr, timedOut });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(20);
  }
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
    dir: "/tmp/admission",
    command: ["bun", "run", "check"],
  });
  expect(parseArgs(["--timeout", "5", "heavy", "--dir", "/tmp/y", "bun", "test"], env)).toEqual({
    help: false,
    resourceClass: "heavy",
    slots: 1,
    timeoutMs: 5_000,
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
  const first = track(
    await acquireSlot({
      dir,
      resourceClass: "heavy",
      slots: 1,
      timeoutMs: 1_000,
      log: () => {},
    }),
  );
  expect(existsSync(first.path)).toBe(true);

  let secondAcquired = false;
  const pending = acquireSlot({
    dir,
    resourceClass: "heavy",
    slots: 1,
    timeoutMs: 2_000,
    log: () => {},
  }).then((lease) => {
    secondAcquired = true;
    return track(lease);
  });
  await sleep(50);
  expect(secondAcquired).toBe(false);

  first.release();
  const second = await pending;
  expect(existsSync(second.path)).toBe(true);
  second.release();
  expect(existsSync(second.path)).toBe(true);
});

test("bounded wait times out with AdmissionTimeoutError", async () => {
  const dir = tempDir();
  track(
    await acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 500,
      log: () => {},
    }),
  );
  await expect(
    acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 120,
      log: () => {},
    }),
  ).rejects.toBeInstanceOf(AdmissionTimeoutError);
});

test("OS lock is released when the owner process dies", async () => {
  const dir = tempDir();
  const ready = join(dir, "ready");
  const childScript = `
    const { acquireSlot } = await import(${JSON.stringify(join(ROOT, "scripts/verify-admission.ts"))});
    const fs = await import("node:fs");
    await acquireSlot({ dir: process.env.LOCK_DIR, resourceClass: "heavy", slots: 1, timeoutMs: 500, log() {} });
    fs.writeFileSync(process.env.READY_FILE, "ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", childScript], {
    env: cleanEnv({ LOCK_DIR: dir, READY_FILE: ready }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForFile(ready);
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  const lease = track(
    await acquireSlot({
      dir,
      resourceClass: "heavy",
      slots: 1,
      timeoutMs: 1_000,
      log: () => {},
    }),
  );
  expect(lease.slot).toBe(0);
});

test("multi-process stress: three waiters never overlap on one heavy slot", async () => {
  const dir = tempDir();
  const events = join(dir, "events.log");
  const childScript = `
    const fs = require("node:fs");
    fs.appendFileSync(process.env.EVENTS_FILE, "enter " + process.env.WAITER_ID + "\\n");
    setTimeout(() => {
      fs.appendFileSync(process.env.EVENTS_FILE, "exit " + process.env.WAITER_ID + "\\n");
    }, 200);
  `;
  const ids = ["waiter-a", "waiter-b", "waiter-c"];
  const results = await Promise.all(
    ids.map((id) =>
      runCliAsync(["heavy", "--dir", dir, process.execPath, "-e", childScript], {
        EVENTS_FILE: events,
        WAITER_ID: id,
      }),
    ),
  );
  for (const result of results) {
    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
  }
  const lines = readFileSync(events, "utf8").trim().split("\n");
  expect(lines.length).toBe(6);
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 2) {
    const [enterKind, enterId] = (lines[index] ?? "").split(" ");
    const [exitKind, exitId] = (lines[index + 1] ?? "").split(" ");
    expect(enterKind).toBe("enter");
    expect(exitKind).toBe("exit");
    expect(exitId).toBe(enterId);
    expect(seen.has(enterId ?? "")).toBe(false);
    seen.add(enterId ?? "");
  }
  expect(seen).toEqual(new Set(ids));
});

test("CLI propagates the command exit code and releases its lock", () => {
  const dir = tempDir();
  const result = runCliSync(["light", "--dir", dir, process.execPath, "-e", "process.exit(7)"]);
  expect(result.status).toBe(7);
  expect(existsSync(join(dir, "light-0.lock"))).toBe(true);
});

test("CLI exits 75 on wait timeout", async () => {
  const dir = tempDir();
  track(
    await acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 500,
      log: () => {},
    }),
  );
  const result = runCliSync(
    ["--timeout", "1", "light", "--dir", dir, process.execPath, "-e", "process.exit(0)"],
    { MQ_ADMISSION_LIGHT_SLOTS: "1" },
  );
  expect(result.status).toBe(75);
  expect(result.stderr).toContain("timed out");
});

test("CLI forwards signals to the child and releases the lock", async () => {
  const dir = tempDir();
  const signalFile = join(dir, "signal.txt");
  const childScript = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {
      fs.writeFileSync(process.env.SIGNAL_FILE, "SIGTERM");
      process.exit(42);
    });
    process.stdout.write("ready\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "scripts/verify-admission.ts"),
      "heavy",
      "--dir",
      dir,
      process.execPath,
      "-e",
      childScript,
    ],
    {
      cwd: ROOT,
      env: cleanEnv({ SIGNAL_FILE: signalFile }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("child did not become ready")), 10_000);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        output += chunk;
        if (output.includes("ready")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("error", reject);
      child.once("close", () => {
        clearTimeout(timer);
        reject(new Error("CLI exited before forwarding test became ready"));
      });
    });
    child.kill("SIGTERM");
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("close", (exitCode, signal) => resolve([exitCode, signal])),
    );
    expect(code).toBe(42);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  expect(readFileSync(signalFile, "utf8")).toBe("SIGTERM");
  const lease = track(
    await acquireSlot({
      dir,
      resourceClass: "heavy",
      slots: 1,
      timeoutMs: 1_000,
      log: () => {},
    }),
  );
  expect(lease.slot).toBe(0);
});

test("CLI returns 127 when the command cannot start", () => {
  const dir = tempDir();
  const result = runCliSync(["light", "--dir", dir, "definitely-missing-mq-admission-command"]);
  expect(result.status).toBe(127);
});

test("CLI reports usage errors and help", () => {
  const bad = runCliSync(["fast", "true"]);
  expect(bad.status).toBe(2);
  expect(bad.stderr).toContain("unknown option or resource class");

  const help = runCliSync(["--help"]);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("Usage:");
});

test("hardening rejects a symlink state directory", async () => {
  const base = tempDir();
  const target = join(base, "real");
  mkdirSync(target, { mode: 0o700 });
  const link = join(base, "link");
  symlinkSync(target, link);
  await expect(
    acquireSlot({
      dir: link,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 100,
      log: () => {},
    }),
  ).rejects.toThrow("symlink");
});

test("hardening rejects a group/world-accessible state directory", async () => {
  const dir = tempDir();
  chmodSync(dir, 0o755);
  await expect(
    acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 100,
      log: () => {},
    }),
  ).rejects.toThrow("group/world accessible");
});

test("hardening rejects a symlink lock path", async () => {
  const dir = tempDir();
  const target = join(dir, "target");
  writeFileSync(target, "x", { mode: 0o600 });
  symlinkSync(target, join(dir, "light-0.lock"));
  await expect(
    acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 100,
      log: () => {},
    }),
  ).rejects.toThrow("symlink");
});

test("hardening rejects a FIFO lock path", async () => {
  const dir = tempDir();
  const fifo = join(dir, "light-0.lock");
  const mkfifo = spawnSync("mkfifo", [fifo]);
  expect(mkfifo.status).toBe(0);
  await expect(
    acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 100,
      log: () => {},
    }),
  ).rejects.toThrow("regular file");
});

test("hardening rejects a directory at the lock path", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "light-0.lock"), { mode: 0o700 });
  await expect(
    acquireSlot({
      dir,
      resourceClass: "light",
      slots: 1,
      timeoutMs: 100,
      log: () => {},
    }),
  ).rejects.toThrow("regular file");
});
