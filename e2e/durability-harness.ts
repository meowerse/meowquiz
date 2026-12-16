// Bundled by durability specs and tools/bench-storage.ts to exercise real browser storage.
import { DATA_LAYOUT, type StorageAdapter } from "../src/contracts/storage";
import { createDemoQuiz, serializeQuiz } from "../src/core/quiz";
import { GameSession } from "../src/core/session";
import { DEFAULT_SETTINGS, serializeSettings } from "../src/core/settings";
import { BrowserStorage } from "../src/services/browser-storage";
import { MemoryStorage } from "../src/services/memory";
import { saveSession, stamped, writeIfNewer } from "../src/services/persistence";
import { scoped } from "../src/services/scoped-storage";

export async function retryAfterOpenFailure(): Promise<{
  firstFailed: boolean;
  wrote: boolean;
  text: string | null;
}> {
  const storage = new BrowserStorage();
  const proto = IDBFactory.prototype;
  const original = proto.open;
  let fail = true;
  proto.open = function (this: IDBFactory, name: string, version?: number) {
    if (fail) {
      fail = false;
      throw new DOMException("transient open failure", "InvalidStateError");
    }
    return version === undefined ? original.call(this, name) : original.call(this, name, version);
  };
  try {
    let firstFailed = false;
    try {
      await storage.writeTextAtomic("durability-probe/open-retry.txt", "first");
    } catch {
      firstFailed = true;
    }
    let wrote = false;
    try {
      await storage.writeTextAtomic("durability-probe/open-retry.txt", "second");
      wrote = true;
    } catch {
      // leave wrote false so the assertion reports the retry failure
    }
    let text: string | null = null;
    try {
      text = await storage.readText("durability-probe/open-retry.txt");
    } catch (error) {
      void error;
    }
    try {
      await storage.remove("durability-probe");
    } catch (error) {
      void error;
    }
    return { firstFailed, wrote, text };
  } finally {
    proto.open = original;
  }
}

export async function blockedOpenRecovery(): Promise<{
  blocked: boolean;
  wrote: boolean;
  text: string | null;
}> {
  const storage = new BrowserStorage();
  const proto = IDBFactory.prototype;
  const original = proto.open;
  let first = true;
  proto.open = function (this: IDBFactory, name: string, version?: number) {
    if (!first)
      return version === undefined ? original.call(this, name) : original.call(this, name, version);
    first = false;
    const fake = new EventTarget() as unknown as IDBOpenDBRequest;
    queueMicrotask(() => fake.dispatchEvent(new Event("blocked")));
    return fake;
  };
  let blocked = false;
  try {
    await storage.writeTextAtomic("durability-probe/blocked.txt", "first");
  } catch {
    blocked = true;
  } finally {
    proto.open = original;
  }
  let wrote = false;
  let text: string | null = null;
  try {
    await storage.writeTextAtomic("durability-probe/blocked.txt", "second");
    wrote = true;
    text = await storage.readText("durability-probe/blocked.txt");
    await storage.remove("durability-probe");
  } catch (error) {
    void error;
  }
  return { blocked, wrote, text };
}

export async function closedConnectionRecovery(): Promise<{
  wrote: boolean;
  text: string | null;
}> {
  const storage = new BrowserStorage();
  const proto = IDBFactory.prototype;
  const original = proto.open;
  let opened: IDBDatabase | null = null;
  proto.open = function (this: IDBFactory, name: string, version?: number) {
    const request =
      version === undefined ? original.call(this, name) : original.call(this, name, version);
    request.addEventListener("success", () => {
      opened = request.result;
    });
    return request;
  };
  try {
    await storage.writeTextAtomic("durability-probe/closed.txt", "before");
    if (!opened) throw new Error("BrowserStorage did not open a connection");
    (opened as IDBDatabase).close();
    let wrote = false;
    let text: string | null = null;
    try {
      await storage.writeTextAtomic("durability-probe/closed.txt", "after");
      wrote = true;
      text = await storage.readText("durability-probe/closed.txt");
      await storage.remove("durability-probe");
    } catch (error) {
      void error;
    }
    return { wrote, text };
  } finally {
    proto.open = original;
  }
}

export async function versionChangeRecovery(): Promise<{
  deleted: boolean;
  wrote: boolean;
  text: string | null;
}> {
  const storage = new BrowserStorage();
  await storage.writeTextAtomic("durability-probe/version.txt", "before");
  let deleted = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("meowquiz");
      request.addEventListener("success", () => resolve());
      request.addEventListener("error", () => reject(request.error));
      request.addEventListener("blocked", () => reject(new Error("delete blocked")));
    });
    deleted = true;
  } catch {
    return { deleted, wrote: false, text: null };
  }
  let wrote = false;
  let text: string | null = null;
  try {
    await storage.writeTextAtomic("durability-probe/version.txt", "after");
    wrote = true;
    text = await storage.readText("durability-probe/version.txt");
    await storage.remove("durability-probe");
  } catch (error) {
    void error;
  }
  return { deleted, wrote, text };
}

export async function casStorm(prefix: string, stamps: number[], tag: string): Promise<boolean[]> {
  const storage = scoped(new BrowserStorage(), prefix);
  const results: boolean[] = [];
  for (const stamp of stamps) {
    results.push(
      await writeIfNewer(
        storage,
        "settings.json",
        JSON.stringify({ savedAt: stamp, value: `${tag}-${stamp}` }),
        stamp,
      ),
    );
  }
  return results;
}

export async function casRead(
  prefix: string,
): Promise<{ savedAt?: number; value?: string } | null> {
  const storage = scoped(new BrowserStorage(), prefix);
  const text = await storage.readText("settings.json");
  return text ? (JSON.parse(text) as { savedAt?: number; value?: string }) : null;
}

interface TimingSummary {
  n: number;
  medianMs: number;
  p95Ms: number;
  minMs: number;
  meanMs: number;
  maxMs: number;
}

export interface BenchmarkResult {
  samples: number;
  batch: number;
  warmup: number;
  memory: Record<string, TimingSummary>;
  indexedDB: Record<string, TimingSummary>;
}

function summarize(durations: number[]): TimingSummary {
  const sorted = [...durations].toSorted((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  const median =
    n % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0);
  // Nearest-rank p95: the first value with at least 95% of samples at or below it.
  const p95 = sorted[Math.ceil(0.95 * n) - 1] ?? 0;
  return {
    n,
    medianMs: Number(median.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    minMs: Number((sorted[0] ?? 0).toFixed(3)),
    meanMs: Number((durations.reduce((sum, value) => sum + value, 0) / n).toFixed(3)),
    maxMs: Number((sorted[n - 1] ?? 0).toFixed(3)),
  };
}

async function timing(
  work: () => Promise<void>,
  samples: number,
  warmup: number,
  batch: number,
): Promise<TimingSummary> {
  for (let index = 0; index < warmup * batch; index += 1) await work();
  const durations: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const started = performance.now();
    for (let op = 0; op < batch; op += 1) await work();
    durations.push((performance.now() - started) / batch);
  }
  return summarize(durations);
}

async function runBackend(
  storage: StorageAdapter,
  samples: number,
  warmup: number,
  batch: number,
): Promise<Record<string, TimingSummary>> {
  let settingsStamp = 1_000_000;
  const settings = async (): Promise<void> => {
    settingsStamp += 1;
    const value = { ...DEFAULT_SETTINGS, teamCount: 2 + (settingsStamp % 11) };
    await writeIfNewer(
      storage,
      DATA_LAYOUT.settings,
      stamped(serializeSettings(value), settingsStamp),
      settingsStamp,
    );
  };

  const quiz = createDemoQuiz();
  const session = GameSession.create(quiz, ["A", "B"]);
  let sessionStamp = 2_000_000;
  await saveSession(storage, session, sessionStamp);
  const checkpoint = async (): Promise<void> => {
    sessionStamp += 1;
    if (session.stage === "question") session.cancelQuestion();
    else session.openQuestion(0, 1);
    await saveSession(storage, session, sessionStamp);
  };

  const snapshotText = JSON.stringify({
    schema: 1,
    revision: "a".repeat(64),
    quiz: serializeQuiz(quiz),
  });
  let snapshotCounter = 0;
  const snapshot = async (): Promise<void> => {
    snapshotCounter += 1;
    const key = `session-quiz/${snapshotCounter.toString(16).padStart(64, "0")}.json`;
    await storage.writeTextAtomic(key, snapshotText);
  };

  return {
    "settings-cas-write": await timing(settings, samples, warmup, batch),
    "session-checkpoint-save": await timing(checkpoint, samples, warmup, batch),
    "snapshot-atomic-write": await timing(snapshot, samples, warmup, batch),
  };
}

export async function benchmark(
  options: { samples?: number; warmup?: number; batch?: number; prefix?: string } = {},
): Promise<BenchmarkResult> {
  const samples = options.samples ?? 50;
  const warmup = options.warmup ?? 3;
  const batch = options.batch ?? 25;
  const prefix = options.prefix ?? `bench-${Date.now().toString(36)}`;
  const memory = await runBackend(new MemoryStorage(), samples, warmup, batch);
  const indexedDB = await runBackend(scoped(new BrowserStorage(), prefix), samples, warmup, batch);
  return { samples, batch, warmup, memory, indexedDB };
}
