#!/usr/bin/env bun
/*
  Host-wide verification admission. Worktree-local gates (Playwright, cargo, builds) can be
  expensive when several run on one machine; this wraps a command behind a small OS advisory
  file-lock semaphore with light/heavy classes and lowers its CPU and IO priority.
*/
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";

export type ResourceClass = "light" | "heavy";

export const DEFAULT_LIGHT_SLOTS = 2;
export const DEFAULT_HEAVY_SLOTS = 1;
export const DEFAULT_TIMEOUT_SECONDS = 30 * 60;

const USAGE = `Usage: bun scripts/verify-admission.ts [options] <light|heavy> [--] <command> [args...]

Runs <command> behind a host-wide OS advisory file-lock semaphore across worktrees,
at nice 19 / ionice idle when those tools are available. Linux and macOS only.

Options:
  --timeout <seconds>  Max wait for a slot (default: MQ_ADMISSION_TIMEOUT_SECONDS or 1800)
  --dir <path>         Lock directory (default: MQ_ADMISSION_DIR or <tmp>/meowquiz-verify-admission-<uid>)
  -h, --help           Show this help

Environment:
  MQ_ADMISSION_LIGHT_SLOTS  Concurrent light slots (default 2)
  MQ_ADMISSION_HEAVY_SLOTS  Concurrent heavy slots (default 1)
Exit codes: command code, 75 on wait timeout, 127 if the command cannot start, 2 on usage error.`;

export interface SlotOptions {
  dir: string;
  resourceClass: ResourceClass;
  slots: number;
  timeoutMs: number;
  commandLabel?: string;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export interface SlotLease {
  resourceClass: ResourceClass;
  slot: number;
  path: string;
  token: string;
  release(): void;
}

interface LockOwner {
  pid: number;
  token: string;
  startedAt: number;
  command?: string;
}

export class AdmissionTimeoutError extends Error {
  readonly resourceClass: ResourceClass;
  readonly timeoutMs: number;

  constructor(resourceClass: ResourceClass, timeoutMs: number) {
    super(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for a ${resourceClass} slot`);
    this.resourceClass = resourceClass;
    this.timeoutMs = timeoutMs;
  }
}

export type ParsedCli =
  | { help: true }
  | {
      help: false;
      resourceClass: ResourceClass;
      slots: number;
      timeoutMs: number;
      dir: string;
      command: string[];
    };

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type Flock = (fd: number, operation: number) => number;

let cachedFlock: Flock | null = null;

function unsupportedPlatformMessage(): string {
  return `verify-admission: OS advisory file locks are supported only on Linux and macOS (current platform: ${process.platform})`;
}

function loadFlock(): Flock {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Error(unsupportedPlatformMessage());
  }
  if (cachedFlock) return cachedFlock;
  const candidates =
    process.platform === "darwin" ? ["libc.dylib", "libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const library = dlopen(candidate, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      cachedFlock = library.symbols["flock"] as Flock;
      return cachedFlock;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `verify-admission: cannot load libc flock(2): ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveInteger(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function envInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  return raw === undefined || raw === "" ? fallback : positiveInteger(name, raw);
}

export function defaultAdmissionDir(env: Record<string, string | undefined> = process.env): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(env["TMPDIR"] ?? tmpdir(), `meowquiz-verify-admission-${uid}`);
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCli {
  const args = [...argv];
  let resourceClass: ResourceClass | undefined;
  let timeoutSeconds = envInteger(env, "MQ_ADMISSION_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS);
  let dir = env["MQ_ADMISSION_DIR"]?.trim() || defaultAdmissionDir(env);

  while (args.length > 0) {
    const arg = args[0] ?? "";
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg === "--") {
      args.shift();
      break;
    }
    if (arg === "light" || arg === "heavy") {
      if (resourceClass) throw new Error(`duplicate resource class: ${arg}`);
      resourceClass = arg;
      args.shift();
      continue;
    }
    const equals = arg.indexOf("=");
    const option = equals >= 0 ? arg.slice(0, equals) : arg;
    const inline = equals >= 0 ? arg.slice(equals + 1) : undefined;
    if (option === "--timeout" || option === "--dir") {
      args.shift();
      const value = inline ?? args.shift();
      if (value === undefined || value === "") throw new Error(`${option} needs a value`);
      if (option === "--timeout") timeoutSeconds = positiveInteger(option, value);
      else dir = value;
      continue;
    }
    if (resourceClass) break;
    throw new Error(`unknown option or resource class: ${arg}`);
  }

  if (!resourceClass) throw new Error("missing resource class: light or heavy");
  if (args.length === 0) throw new Error("missing command after resource class");

  const slots =
    resourceClass === "light"
      ? envInteger(env, "MQ_ADMISSION_LIGHT_SLOTS", DEFAULT_LIGHT_SLOTS)
      : envInteger(env, "MQ_ADMISSION_HEAVY_SLOTS", DEFAULT_HEAVY_SLOTS);

  return {
    help: false,
    resourceClass,
    slots,
    timeoutMs: timeoutSeconds * 1000,
    dir,
    command: args,
  };
}

function ensureStateDir(dir: string): void {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Error(unsupportedPlatformMessage());
  }
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = lstatSync(dir);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`verify-admission: lock directory must not be a symlink: ${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`verify-admission: lock directory is not a directory: ${dir}`);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `verify-admission: lock directory is owned by uid ${stat.uid}, expected uid ${uid}: ${dir}`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(
      `verify-admission: lock directory is group/world accessible (mode ${(
        stat.mode & 0o777
      ).toString(8)}): ${dir}`,
    );
  }
}

function openLockFile(path: string, create: boolean): number | null {
  let existing;
  try {
    existing = lstatSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`verify-admission: lock path must not be a symlink: ${path}`);
    }
    if (!existing.isFile()) {
      throw new Error(`verify-admission: lock path is not a regular file: ${path}`);
    }
  }
  // Bun openSync sets FD_CLOEXEC on POSIX, so the spawned command cannot inherit the lock fd.
  const flags =
    fsConstants.O_RDWR |
    fsConstants.O_NOFOLLOW |
    fsConstants.O_NONBLOCK |
    (create ? fsConstants.O_CREAT : 0);
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (error) {
    if (errorCode(error) === "ENOENT" && !create) return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`verify-admission: lock path is not a regular file: ${path}`);
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Best-effort close of a rejected descriptor.
    }
    throw error;
  }
  return fd;
}

function writeOwnerMetadata(fd: number, owner: LockOwner): void {
  try {
    ftruncateSync(fd, 0);
    writeFileSync(fd, JSON.stringify(owner));
  } catch {
    // Diagnostic metadata only; the kernel lock is authoritative.
  }
}

function tryLockSlot(lockPath: string, owner: LockOwner): { fd: number; token: string } | null {
  const flock = loadFlock();
  const fd = openLockFile(lockPath, true);
  if (fd === null) return null;
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    try {
      closeSync(fd);
    } catch {
      // Best-effort close when another process owns the slot.
    }
    return null;
  }
  try {
    writeOwnerMetadata(fd, owner);
  } catch (error) {
    try {
      flock(fd, LOCK_UN);
      closeSync(fd);
    } catch {
      // Best-effort release on metadata failure.
    }
    throw error;
  }
  return { fd, token: owner.token };
}

function createLease(lease: Omit<SlotLease, "release">, fd: number, flock: Flock): SlotLease {
  let released = false;
  return {
    ...lease,
    release: () => {
      if (released) return;
      released = true;
      try {
        flock(fd, LOCK_UN);
      } catch {
        // Best-effort unlock; closing the descriptor also releases the lock.
      }
      try {
        closeSync(fd);
      } catch {
        // Best-effort close must not mask the command exit code.
      }
    },
  };
}

export async function acquireSlot(options: SlotOptions): Promise<SlotLease> {
  const {
    dir,
    resourceClass,
    slots,
    timeoutMs,
    commandLabel,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = (message: string) => process.stderr.write(`${message}\n`),
  } = options;
  if (!Number.isInteger(slots) || slots < 1) throw new Error("slots must be a positive integer");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("timeout must be >= 0");

  ensureStateDir(dir);
  const flock = loadFlock();
  const token = randomUUID();
  const owner: LockOwner = {
    pid: process.pid,
    token,
    startedAt: Date.now(),
    ...(commandLabel ? { command: commandLabel.slice(0, 200) } : {}),
  };
  const deadline = Date.now() + timeoutMs;
  let warned = false;

  for (;;) {
    for (let slot = 0; slot < slots; slot++) {
      const lockPath = join(dir, `${resourceClass}-${slot}.lock`);
      const locked = tryLockSlot(lockPath, owner);
      if (locked) {
        return createLease(
          { resourceClass, slot, path: lockPath, token: locked.token },
          locked.fd,
          flock,
        );
      }
    }
    if (Date.now() >= deadline) throw new AdmissionTimeoutError(resourceClass, timeoutMs);
    if (!warned) {
      log(`verify-admission: waiting for ${resourceClass} slot (max ${slots})`);
      warned = true;
    }
    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }
}

export function commandPrefix(): string[] {
  if (process.platform === "win32") return [];
  const nice = Bun.which("nice");
  const ionice = Bun.which("ionice");
  if (nice && ionice) return [nice, "-n", "19", ionice, "-c", "3"];
  if (nice) return [nice, "-n", "19"];
  if (ionice) return [ionice, "-c", "3"];
  return [];
}

function runCommand(
  command: string[],
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number; signal: NodeJS.Signals | null }> {
  const argv = [...commandPrefix(), ...command];
  const [executable, ...args] = argv;
  if (!executable) return Promise.reject(new Error("missing command"));
  const child = spawn(executable, args, { stdio: "inherit", env });
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const forward = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const signal of signals) process.on(signal, forward);
  return new Promise<{ exitCode: number; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ exitCode: code ?? 0, signal }));
  }).finally(() => {
    for (const signal of signals) process.off(signal, forward);
  });
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  let parsed: ParsedCli;
  try {
    parsed = parseArgs(argv, env);
  } catch (error) {
    process.stderr.write(`verify-admission: ${errorMessage(error)}\n${USAGE}\n`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  let lease: SlotLease | null = null;
  try {
    lease = await acquireSlot({
      dir: parsed.dir,
      resourceClass: parsed.resourceClass,
      slots: parsed.slots,
      timeoutMs: parsed.timeoutMs,
      commandLabel: parsed.command.join(" "),
    });
    const result = await runCommand(parsed.command, env);
    if (result.signal) {
      const signum = osConstants.signals[result.signal] ?? 1;
      return 128 + signum;
    }
    return result.exitCode;
  } catch (error) {
    if (error instanceof AdmissionTimeoutError) {
      process.stderr.write(`verify-admission: ${error.message}\n`);
      return 75;
    }
    process.stderr.write(`verify-admission: ${errorMessage(error)}\n`);
    return errorCode(error) === "ENOENT" ? 127 : 1;
  } finally {
    lease?.release();
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
