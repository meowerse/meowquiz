#!/usr/bin/env bun
/*
  Host-wide verification admission. Worktree-local gates (Playwright, cargo, builds) can be
  expensive when several run on one machine; this wraps a command behind a small portable
  file-lock semaphore with light/heavy classes and lowers its CPU and IO priority.
*/
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";

export type ResourceClass = "light" | "heavy";

export const DEFAULT_LIGHT_SLOTS = 2;
export const DEFAULT_HEAVY_SLOTS = 1;
export const DEFAULT_TIMEOUT_SECONDS = 30 * 60;
export const DEFAULT_STALE_SECONDS = 12 * 60 * 60;
const MALFORMED_LOCK_GRACE_MS = 5_000;

const USAGE = `Usage: bun scripts/verify-admission.ts [options] <light|heavy> [--] <command> [args...]

Runs <command> behind a host-wide file-lock semaphore across worktrees, at
nice 19 / ionice idle when those tools are available.

Options:
  --timeout <seconds>  Max wait for a slot (default: MQ_ADMISSION_TIMEOUT_SECONDS or 1800)
  --stale <seconds>    Reclaim locks older than this (default: MQ_ADMISSION_STALE_SECONDS or 43200)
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
  staleMs: number;
  commandLabel?: string;
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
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
      staleMs: number;
      dir: string;
      command: string[];
    };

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
  let staleSeconds = envInteger(env, "MQ_ADMISSION_STALE_SECONDS", DEFAULT_STALE_SECONDS);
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
    if (option === "--timeout" || option === "--stale" || option === "--dir") {
      args.shift();
      const value = inline ?? args.shift();
      if (value === undefined || value === "") throw new Error(`${option} needs a value`);
      if (option === "--timeout") timeoutSeconds = positiveInteger(option, value);
      else if (option === "--stale") staleSeconds = positiveInteger(option, value);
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
    staleMs: staleSeconds * 1000,
    dir,
    command: args,
  };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function parseOwner(raw: string): LockOwner | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    const pid = record["pid"];
    const token = record["token"];
    const startedAt = record["startedAt"];
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      typeof token !== "string" ||
      typeof startedAt !== "number"
    ) {
      return null;
    }
    return {
      pid,
      token,
      startedAt,
      ...(typeof record["command"] === "string" ? { command: record["command"] } : {}),
    };
  } catch {
    return null;
  }
}

function removeTemp(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best-effort cleanup of a unique temporary path.
  }
}

function tryCreateLock(dir: string, lockPath: string, owner: LockOwner): boolean {
  const temp = join(dir, `.owner-${process.pid}-${owner.token}.tmp`);
  writeFileSync(temp, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, lockPath);
    removeTemp(temp);
    return true;
  } catch (error) {
    removeTemp(temp);
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

function releaseLock(lockPath: string, token: string): void {
  try {
    const current = parseOwner(readFileSync(lockPath, "utf8"));
    if (current?.token === token) unlinkSync(lockPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function restoreQuarantinedLock(dir: string, lockPath: string, raw: string): void {
  const temp = join(dir, `.restore-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, raw, { flag: "wx", mode: 0o600 });
    try {
      linkSync(temp, lockPath);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Best-effort cleanup: the quarantine path is still removed by the caller.
    }
  }
}

function reclaimStaleSlot(
  dir: string,
  lockPath: string,
  slot: number,
  staleMs: number,
  now: () => number,
  pidAlive: (pid: number) => boolean,
  log: (message: string) => void,
): boolean {
  let stat;
  try {
    stat = statSync(lockPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  const owner = parseOwner(raw);
  const ageMs = Math.max(0, now() - stat.mtimeMs);
  let reason: string | null = null;
  if (!owner) {
    if (ageMs > Math.min(MALFORMED_LOCK_GRACE_MS, staleMs)) reason = "unreadable lock metadata";
    else return false;
  } else if (!pidAlive(owner.pid)) {
    reason = `owner pid ${owner.pid} is gone`;
  } else if (ageMs > staleMs) {
    reason = `lock age ${Math.round(ageMs / 1000)}s exceeds ${Math.round(staleMs / 1000)}s`;
  }
  if (!reason) return false;

  // Move the candidate aside, then verify it still matches what was inspected. Content is
  // immutable for live locks, so a mismatch means a fresh owner won the slot in between.
  const quarantine = join(dir, `.stale-${process.pid}-${randomUUID()}.lock`);
  try {
    renameSync(lockPath, quarantine);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  let moved = "";
  try {
    moved = readFileSync(quarantine, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  if (moved !== raw) {
    restoreQuarantinedLock(dir, lockPath, moved);
  }
  try {
    unlinkSync(quarantine);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  if (moved !== raw) return false;
  log(`verify-admission: reclaimed stale ${slot} lock (${reason})`);
  return true;
}

function createLease(lease: Omit<SlotLease, "release">): SlotLease {
  let released = false;
  return {
    ...lease,
    release: () => {
      if (released) return;
      released = true;
      releaseLock(lease.path, lease.token);
    },
  };
}

export async function acquireSlot(options: SlotOptions): Promise<SlotLease> {
  const {
    dir,
    resourceClass,
    slots,
    timeoutMs,
    staleMs,
    commandLabel,
    now = Date.now,
    pidAlive = isPidAlive,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = (message: string) => process.stderr.write(`${message}\n`),
  } = options;
  if (!Number.isInteger(slots) || slots < 1) throw new Error("slots must be a positive integer");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("timeout must be >= 0");
  if (!Number.isFinite(staleMs) || staleMs <= 0) throw new Error("stale timeout must be > 0");

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const owner: LockOwner = {
    pid: process.pid,
    token,
    startedAt: now(),
    ...(commandLabel ? { command: commandLabel.slice(0, 200) } : {}),
  };
  const deadline = now() + timeoutMs;
  let warned = false;

  for (;;) {
    for (let slot = 0; slot < slots; slot++) {
      const lockPath = join(dir, `${resourceClass}-${slot}.lock`);
      if (tryCreateLock(dir, lockPath, owner)) {
        return createLease({ resourceClass, slot, path: lockPath, token });
      }
      if (
        reclaimStaleSlot(dir, lockPath, slot, staleMs, now, pidAlive, log) &&
        tryCreateLock(dir, lockPath, owner)
      ) {
        return createLease({ resourceClass, slot, path: lockPath, token });
      }
    }
    if (now() >= deadline) throw new AdmissionTimeoutError(resourceClass, timeoutMs);
    if (!warned) {
      log(`verify-admission: waiting for ${resourceClass} slot (max ${slots})`);
      warned = true;
    }
    await sleep(Math.min(100, Math.max(10, deadline - now())));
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
      staleMs: parsed.staleMs,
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
