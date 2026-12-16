import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { expect, openMenu, savedText, SEED_MANUAL_VERDICT, startGame, test } from "./fixtures";

const origin = `http://127.0.0.1:${process.env["MQ_E2E_PORT"] ?? "4173"}`;
const tempBase = (): string => (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());

let harnessBody: string | null = null;
function harnessSource(): string {
  if (harnessBody) return harnessBody;
  const dir = mkdtempSync(join(tempBase(), "mq-durable-bundle-"));
  try {
    execFileSync("bun", [
      "build",
      "e2e/durability-harness.ts",
      "--outfile",
      join(dir, "durability-harness.js"),
      "--target",
      "browser",
    ]);
    harnessBody = readFileSync(join(dir, "durability-harness.js"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return harnessBody;
}

async function routeHarness(context: BrowserContext): Promise<void> {
  const body = harnessSource();
  await context.route("**/durability-harness.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body }),
  );
}

function readEntry(page: Page, key: string): Promise<string | null> {
  return page.evaluate(
    (entryKey) =>
      new Promise<string | null>((resolve, reject) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const db = open.result;
          const request = db.transaction("files", "readonly").objectStore("files").get(entryKey);
          request.addEventListener("error", () => {
            db.close();
            reject(request.error);
          });
          request.addEventListener("success", () => {
            db.close();
            resolve((request.result as { text?: string } | undefined)?.text ?? null);
          });
        });
      }),
    key,
  );
}

function keysOf(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const db = open.result;
          const request = db.transaction("files", "readonly").objectStore("files").getAllKeys();
          request.addEventListener("error", () => {
            db.close();
            reject(request.error);
          });
          request.addEventListener("success", () => {
            db.close();
            resolve(request.result.filter((key): key is string => typeof key === "string"));
          });
        });
      }),
  );
}

function writeEntry(page: Page, key: string, text: string): Promise<void> {
  return page.evaluate(
    (entry) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const db = open.result;
          const tx = db.transaction("files", "readwrite");
          tx.objectStore("files").put({ kind: "text", text: entry.text }, entry.key);
          tx.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          tx.addEventListener("error", () => {
            db.close();
            reject(tx.error);
          });
          tx.addEventListener("abort", () => {
            db.close();
            reject(tx.error ?? new Error("aborted"));
          });
        });
      }),
    { key, text },
  );
}

function watchPage(page: Page): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol === "blob:" || url.protocol === "data:") return;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      problems.push(`remote request: ${request.url()}`);
    }
  });
  return problems;
}

function launchProfile(dir: string): Promise<BrowserContext> {
  return chromium
    .launchPersistentContext(dir, {
      headless: true,
      locale: "ru-RU",
      reducedMotion: "reduce",
      extraHTTPHeaders: { "Accept-Language": "ru-RU,ru;q=0.9" },
    })
    .then(async (context) => {
      await context.addInitScript(SEED_MANUAL_VERDICT);
      return context;
    });
}

function rawChromiumExecutable(): string {
  const override = process.env["MQ_DURABILITY_CHROMIUM"];
  if (override) return override;
  const full = chromium.executablePath();
  if (existsSync(full)) return full;
  // CI installs `--only-shell`, so the full Chrome binary is absent; use the headless shell.
  const version = /chromium-\d+/.exec(full)?.[0];
  const cache = /^(.*?)[\\/]chromium-\d+[\\/]/.exec(full)?.[1];
  if (version && cache) {
    const shellDir = join(cache, version.replace(/^chromium-/, "chromium_headless_shell-"));
    if (existsSync(shellDir)) {
      for (const subdir of readdirSync(shellDir)) {
        for (const name of ["chrome-headless-shell", "chrome-headless-shell.exe"]) {
          const candidate = join(shellDir, subdir, name);
          if (existsSync(candidate)) return candidate;
        }
      }
    }
  }
  return full;
}

async function launchRawChromium(dir: string): Promise<{
  child: ChildProcess;
  page: Page;
  close: () => Promise<void>;
}> {
  const portFile = join(dir, "DevToolsActivePort");
  if (existsSync(portFile)) rmSync(portFile);
  const executable = rawChromiumExecutable();
  const headlessShell = /headless[-_]shell/.test(executable);
  const child = spawn(
    executable,
    [
      ...(headlessShell ? [] : ["--headless=new"]),
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-4000);
  });
  let exited: number | null = null;
  let spawnError: Error | null = null;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code) => {
    exited = code ?? 0;
  });
  let port: number | null = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (exited !== null || spawnError) break;
    try {
      const candidate = Number(readFileSync(portFile, "utf8").split("\n")[0]?.trim());
      if (Number.isInteger(candidate) && candidate > 0 && candidate <= 65535) {
        port = candidate;
        break;
      }
    } catch (error) {
      void error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!port) {
    child.kill("SIGKILL");
    throw new Error(
      `Chromium did not expose a DevTools port (exit=${String(exited)}, file=${executable}` +
        `${spawnError ? `, spawn=${spawnError.message}` : ""}): ${stderr}`,
    );
  }
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    await context.addInitScript(SEED_MANUAL_VERDICT);
    const page = context.pages()[0] ?? (await context.newPage());
    const running = browser;
    return {
      child,
      page,
      close: async () => {
        try {
          await running.close();
        } catch (error) {
          void error;
        }
        if (exited === null) {
          child.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            if (exited !== null) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 2000);
            timer.unref?.();
            child.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      },
    };
  } catch (error) {
    if (browser) {
      try {
        await browser.close();
      } catch (closeError) {
        void closeError;
      }
    }
    child.kill("SIGKILL");
    throw error;
  }
}

function runStorm(target: Page, targetPrefix: string, stamps: number[], tag: string) {
  return target.evaluate(
    async (input) => {
      const module = (await import(input.url)) as {
        casStorm: (prefix: string, stamps: number[], tag: string) => Promise<boolean[]>;
      };
      return module.casStorm(input.prefix, input.stamps, input.tag);
    },
    { url: "/durability-harness.js", prefix: targetPrefix, stamps, tag },
  );
}

function readCas(target: Page, targetPrefix: string) {
  return target.evaluate(
    async ({ url, prefix }) => {
      const module = (await import(url)) as {
        casRead: (prefix: string) => Promise<{ savedAt?: number; value?: string } | null>;
      };
      return module.casRead(prefix);
    },
    { url: "/durability-harness.js", prefix: targetPrefix },
  );
}

test("a scoring write interrupted before reload is recovered from the session journal", async ({
  page,
}) => {
  await openMenu(page);
  await startGame(page);
  await expect.poll(() => savedText(page)).toContain('"open":{"themeIndex":0,"questionIndex":1}');
  await page.getByTestId("reveal-answer").click();
  await expect.poll(() => savedText(page)).toContain('"reveal":true');

  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const flag = window as unknown as { failSessionPut: boolean };
    flag.failSessionPut = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      if (flag.failSessionPut && this.name === "files" && args[1] === "session.json") {
        throw new DOMException("quota", "QuotaExceededError");
      }
      return put.apply(this, args);
    };
  });
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeVisible();
  const old = JSON.parse((await savedText(page)) ?? "{}") as {
    checkpoint?: { teams?: { score: number }[]; answered?: string[]; reveal?: boolean };
  };
  expect(old.checkpoint?.reveal).toBe(true);
  expect(old.checkpoint?.answered).not.toContain("0:1");
  expect(old.checkpoint?.teams?.[0]?.score).toBe(0);

  await page.reload();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.locator(".scoreboard")).toContainText("200");
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeHidden();
  const stored = JSON.parse((await savedText(page)) ?? "{}") as {
    checkpoint?: { teams?: { score: number }[]; answered?: string[]; open?: unknown };
  };
  expect(stored.checkpoint?.teams?.[0]?.score).toBe(200);
  expect(stored.checkpoint?.answered).toContain("0:1");
  expect(stored.checkpoint?.open).toBeNull();
  const journal = await page.evaluate(() => localStorage.getItem("meowquiz:journal:local:session"));
  expect(journal).toBeNull();
});

test("reloading immediately after each score keeps the final score", async ({ page }) => {
  await openMenu(page);
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-screen")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.locator(".scoreboard")).toContainText("200");

  await page.getByTestId("tile-0-2").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-screen")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.locator(".scoreboard")).toContainText("200");
  const stored = JSON.parse((await savedText(page)) ?? "{}") as {
    checkpoint?: { answered?: string[] };
  };
  expect(stored.checkpoint?.answered).toEqual(expect.arrayContaining(["0:1", "0:2"]));
});

test("a corrupted snapshot is repaired on the next save and reload resumes", async ({ page }) => {
  await openMenu(page);
  await startGame(page);
  await expect.poll(() => savedText(page)).toContain('"checkpoint"');
  const checkpoint = JSON.parse((await savedText(page)) ?? "{}") as {
    checkpoint?: { quizRevision?: string };
  };
  const revision = checkpoint.checkpoint?.quizRevision;
  expect(revision).toBeTruthy();
  const snapshotKey = `session-quiz/${String(revision)}.json`;
  expect(await keysOf(page)).toContain(snapshotKey);
  await writeEntry(page, snapshotKey, JSON.stringify({ schema: 1, revision, quiz: {} }));

  // The next checkpoint save verifies the expected snapshot path and rewrites it atomically.
  await page.getByTestId("reveal-answer").click();
  await expect.poll(() => savedText(page)).toContain('"reveal":true');
  const repaired = JSON.parse((await readEntry(page, snapshotKey)) ?? "{}") as {
    schema?: number;
    revision?: string;
    quiz?: unknown;
  };
  expect(repaired.schema).toBe(1);
  expect(repaired.revision).toBe(revision);
  expect(repaired.quiz).toBeDefined();

  await page.reload();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await expect(page.getByTestId("answer-panel")).toBeVisible();
});

test("a quota failure during scoring keeps the old checkpoint intact and retry commits", async ({
  page,
}) => {
  await openMenu(page);
  await startGame(page);
  await expect.poll(() => savedText(page)).toContain('"open":{"themeIndex":0,"questionIndex":1}');
  await page.getByTestId("reveal-answer").click();
  await expect.poll(() => savedText(page)).toContain('"reveal":true');

  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const flag = window as unknown as { failSessionPut: boolean };
    flag.failSessionPut = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      if (flag.failSessionPut && this.name === "files" && args[1] === "session.json") {
        throw new DOMException("quota", "QuotaExceededError");
      }
      return put.apply(this, args);
    };
  });
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeVisible();
  const old = JSON.parse((await savedText(page)) ?? "{}") as {
    checkpoint?: { teams?: { score: number }[]; answered?: string[]; reveal?: boolean };
  };
  expect(old.checkpoint?.reveal).toBe(true);
  expect(old.checkpoint?.answered).not.toContain("0:1");
  expect(old.checkpoint?.teams?.[0]?.score).toBe(0);

  await page.evaluate(() => {
    (window as unknown as { failSessionPut: boolean }).failSessionPut = false;
  });
  await page.getByTestId("verdict-screen").getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByTestId("tile-0-2").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await expect(page.locator(".scoreboard")).toContainText("200");
  await expect.poll(() => savedText(page)).toContain('"score":200');
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeHidden();

  await page.reload();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await expect(page.locator(".scoreboard")).toContainText("200");
});

test("an aborted settings transaction reports failure, keeps the file valid, and retry commits", async ({
  page,
}) => {
  await openMenu(page);
  const group = page.getByRole("group", { name: "Команды" });
  await expect(group.locator("output")).toHaveText("2");
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const flag = window as unknown as { abortSettingsPut: boolean };
    flag.abortSettingsPut = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      const request = put.apply(this, args);
      if (flag.abortSettingsPut && this.name === "files" && args[1] === "settings.json") {
        flag.abortSettingsPut = false;
        this.transaction.abort();
      }
      return request;
    };
  });
  await group.getByRole("button").last().click();
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeVisible();
  expect(JSON.parse((await readEntry(page, "settings.json")) ?? "{}")).toMatchObject({
    teamCount: 2,
  });
  await group.getByRole("button").last().click();
  await expect(group.locator("output")).toHaveText("4");
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeHidden();
  await page.reload();
  await expect(page.getByRole("group", { name: "Команды" }).locator("output")).toHaveText("4");
});

test("a failed IndexedDB open can be retried without reloading", async ({ page, context }) => {
  await routeHarness(context);
  await openMenu(page);
  const outcome = await page.evaluate(async (url) => {
    const module = (await import(url)) as {
      retryAfterOpenFailure: () => Promise<{
        firstFailed: boolean;
        wrote: boolean;
        text: string | null;
      }>;
    };
    return module.retryAfterOpenFailure();
  }, "/durability-harness.js");
  expect(outcome).toEqual({ firstFailed: true, wrote: true, text: "second" });
});

test("blocked, closed and version-changed IndexedDB connections recover without reload", async ({
  context,
}) => {
  await routeHarness(context);
  const probe = await context.newPage();
  const problems = watchPage(probe);
  await probe.goto(`${origin}/sw.js`);
  try {
    const result = await probe.evaluate(async (url) => {
      const module = (await import(url)) as {
        blockedOpenRecovery: () => Promise<{
          blocked: boolean;
          wrote: boolean;
          text: string | null;
        }>;
        closedConnectionRecovery: () => Promise<{
          wrote: boolean;
          text: string | null;
        }>;
        versionChangeRecovery: () => Promise<{
          deleted: boolean;
          wrote: boolean;
          text: string | null;
        }>;
      };
      return {
        blocked: await module.blockedOpenRecovery(),
        closed: await module.closedConnectionRecovery(),
        versionChange: await module.versionChangeRecovery(),
      };
    }, "/durability-harness.js");
    expect(result.blocked).toEqual({ blocked: true, wrote: true, text: "second" });
    expect(result.closed).toEqual({ wrote: true, text: "after" });
    expect(result.versionChange).toEqual({ deleted: true, wrote: true, text: "after" });
    expect(problems).toEqual([]);
  } finally {
    await probe.close();
  }
});

test("simultaneous writers from two pages serialize with first-wins CAS", async ({
  page,
  context,
}) => {
  await routeHarness(context);
  await openMenu(page);
  const first = await context.newPage();
  const second = await context.newPage();
  await Promise.all([first.goto("/sw.js"), second.goto("/sw.js")]);
  const prefix = `storm-${Date.now()}`;
  const even = Array.from({ length: 15 }, (_, index) => (index + 1) * 2);
  const odd = Array.from({ length: 15 }, (_, index) => index * 2 + 1);
  const [fromFirst, fromSecond] = await Promise.all([
    runStorm(first, prefix, even, "A"),
    runStorm(second, prefix, odd, "B"),
  ]);
  expect(fromFirst).toHaveLength(15);
  expect(fromSecond).toHaveLength(15);
  expect([...fromFirst, ...fromSecond].every((value) => typeof value === "boolean")).toBe(true);
  expect(await readCas(first, prefix)).toEqual({ savedAt: 30, value: "A-30" });

  const equalPrefix = `${prefix}-equal`;
  const [equalFirst, equalSecond] = await Promise.all([
    runStorm(first, equalPrefix, [100], "A"),
    runStorm(second, equalPrefix, [100], "B"),
  ]);
  expect([...equalFirst, ...equalSecond].filter(Boolean)).toHaveLength(1);
  const winner = equalFirst[0] ? "A" : "B";
  expect(await readCas(first, equalPrefix)).toEqual({
    savedAt: 100,
    value: `${winner}-100`,
  });
  await first.close();
  await second.close();
});

test("a second operator tab is gated; closing the first promotes it and replays the journal", async ({
  page,
  context,
}) => {
  await openMenu(page);
  await startGame(page);
  const second = await context.newPage();
  const problems = watchPage(second);
  await second.goto("/");
  await expect(second.getByTestId("host-other-tab")).toContainText("Уже открыто в другой вкладке");
  await expect(second.getByTestId("start-game")).toHaveCount(0);
  await expect(second.getByTestId("open-editor")).toHaveCount(0);

  await page.getByTestId("reveal-answer").click();
  await expect.poll(() => savedText(page)).toContain('"reveal":true');
  // The checkpoint write fails in the first tab: only the synchronous journal holds the score.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const flag = window as unknown as { failSessionPut: boolean };
    flag.failSessionPut = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      if (flag.failSessionPut && this.name === "files" && args[1] === "session.json") {
        throw new DOMException("quota", "QuotaExceededError");
      }
      return put.apply(this, args);
    };
  });
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-screen")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeVisible();
  const journalBefore = await page.evaluate(() =>
    localStorage.getItem("meowquiz:journal:local:session"),
  );
  expect(journalBefore).toContain('"score":200');
  const diskBefore = JSON.parse((await savedText(page)) ?? "{}") as {
    checkpoint?: { teams?: { score: number }[]; answered?: string[] };
  };
  expect(diskBefore.checkpoint?.teams?.[0]?.score).toBe(0);
  expect(diskBefore.checkpoint?.answered).not.toContain("0:1");
  await page.close();

  await expect(second.getByTestId("resume-game")).toBeVisible();
  await second.getByTestId("resume-game").click();
  await expect(second.getByTestId("board-grid")).toBeVisible();
  await expect(second.locator(".scoreboard")).toContainText("200");
  await expect
    .poll(() => second.evaluate(() => localStorage.getItem("meowquiz:journal:local:session")))
    .toBeNull();
  await expect.poll(() => savedText(second)).toContain('"score":200');
  expect(problems).toEqual([]);
});

test("a failed startup replay stays in retry state and never overwrites stored settings", async ({
  page,
}) => {
  await openMenu(page);
  const group = page.getByRole("group", { name: "Команды" });
  await group.getByRole("button").last().click();
  await group.getByRole("button").last().click();
  await expect(group.locator("output")).toHaveText("4");
  await expect
    .poll(async () => {
      const stored = JSON.parse((await readEntry(page, "settings.json")) ?? "{}") as {
        teamCount?: number;
      };
      return stored.teamCount;
    })
    .toBe(4);

  await startGame(page);
  await expect.poll(() => savedText(page)).toContain('"open":{"themeIndex":0,"questionIndex":1}');
  await page.getByTestId("reveal-answer").click();
  await expect.poll(() => savedText(page)).toContain('"reveal":true');
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const flag = window as unknown as { failSessionPut: boolean };
    flag.failSessionPut = true;
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      if (flag.failSessionPut && this.name === "files" && args[1] === "session.json") {
        throw new DOMException("quota", "QuotaExceededError");
      }
      return put.apply(this, args);
    };
  });
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem("meowquiz:journal:local:session")),
  ).toContain('"score":200');
  const settingsBefore = await readEntry(page, "settings.json");

  await page.evaluate(() => localStorage.setItem("mq:fail-replay", "1"));
  await page.addInitScript(() => {
    const calls: string[] = [];
    const dbName = "meowquiz";
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- injected into the page
    const openDb = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(dbName, 1);
        request.addEventListener("upgradeneeded", () => {
          if (!request.result.objectStoreNames.contains("files"))
            request.result.createObjectStore("files");
        });
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- injected into the page
    const requestOf = <T>(source: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        source.addEventListener("success", () => resolve(source.result));
        source.addEventListener("error", () => reject(source.error));
      });
    const run = async <T>(
      mode: IDBTransactionMode,
      work: (store: IDBObjectStore) => Promise<T>,
    ): Promise<T> => {
      const db = await openDb();
      try {
        return await new Promise<T>((resolve, reject) => {
          const tx = db.transaction("files", mode);
          const store = tx.objectStore("files");
          let value: T;
          void work(store).then(
            (result) => {
              value = result;
            },
            (error: unknown) => {
              try {
                tx.abort();
              } catch {
                // already aborted
              }
              reject(error);
            },
          );
          tx.addEventListener("complete", () => {
            db.close();
            resolve(value);
          });
          tx.addEventListener("error", () => {
            db.close();
            reject(tx.error ?? new Error("idb error"));
          });
          tx.addEventListener("abort", () => {
            db.close();
            reject(tx.error ?? new Error("idb aborted"));
          });
        });
      } catch (error) {
        db.close();
        throw error;
      }
    };
    const storedKeys = async (): Promise<string[]> =>
      run("readonly", async (store) => {
        const keys = await requestOf(store.getAllKeys());
        return keys.filter((key): key is string => typeof key === "string");
      });
    const writeText = async (path: string, text: string) =>
      run("readwrite", async (store) => {
        await requestOf(store.put({ kind: "text", text }, path));
      });
    Reflect.set(window, "mqTauriCalls", calls);
    Reflect.set(window, "__TAURI_INTERNALS__", {
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        calls.push(command);
        if (command === "get_window_geometry") return { width: 1111, height: 777, x: 5, y: 7 };
        if (
          command === "window_is_fullscreen" ||
          command === "window_is_maximized" ||
          command === "window_is_minimized" ||
          command === "viewer_window_open"
        ) {
          return false;
        }
        if (command === "get_storage_info")
          return { root: "mock", portable: true, fallback: false };
        if (command === "list_root")
          return storedKeys().then((keys) => keys.filter((key) => !key.includes("/")));
        if (command === "list_dir") {
          const prefix = `${String(args["path"])}/`;
          return storedKeys().then((keys) =>
            [
              ...new Set(
                keys
                  .filter((key) => key.startsWith(prefix))
                  .map((key) => key.slice(prefix.length).split("/")[0])
                  .filter((name): name is string => Boolean(name)),
              ),
            ].toSorted(),
          );
        }
        if (command === "measure_dir") return { files: 0, bytes: 0 };
        if (command === "read_bytes") {
          const path = String(args["path"]);
          return run("readonly", async (store) => {
            const entry = (await requestOf(store.get(path))) as
              | { kind: "text"; text: string }
              | { kind: "bytes"; bytes: ArrayBuffer }
              | undefined;
            if (!entry) return null;
            return Array.from(
              entry.kind === "text"
                ? new TextEncoder().encode(entry.text)
                : new Uint8Array(entry.bytes),
            );
          });
        }
        if (command === "write_bytes_atomic") {
          const path = String(args["path"]);
          const encoded = new Uint8Array(args["bytes"] as number[]);
          if (path.endsWith(".json")) await writeText(path, new TextDecoder().decode(encoded));
          else {
            await run("readwrite", async (store) => {
              await requestOf(store.put({ kind: "bytes", bytes: encoded.buffer }, path));
            });
          }
          return null;
        }
        if (command === "write_text_if_newer") {
          const path = String(args["path"]);
          if (localStorage.getItem("mq:fail-replay") === "1" && path === "session.json") {
            throw new DOMException("quota", "QuotaExceededError");
          }
          const stamp = Number(args["stamp"]);
          return run("readwrite", async (store) => {
            const entry = (await requestOf(store.get(path))) as
              | { kind: "text"; text: string }
              | { kind: "bytes"; bytes: ArrayBuffer }
              | undefined;
            const text =
              entry?.kind === "text"
                ? entry.text
                : entry?.kind === "bytes"
                  ? new TextDecoder().decode(entry.bytes)
                  : null;
            const parsed = JSON.parse(text ?? "null") as { savedAt?: unknown } | null;
            const savedAt = typeof parsed?.savedAt === "number" ? parsed.savedAt : 0;
            if (savedAt >= stamp) return false;
            await requestOf(store.put({ kind: "text", text: String(args["contents"]) }, path));
            return true;
          });
        }
        if (command === "remove_entry") {
          const path = String(args["path"]);
          await run("readwrite", async (store) => {
            const keys = await requestOf(store.getAllKeys());
            for (const key of keys) {
              if (typeof key === "string" && (key === path || key.startsWith(`${path}/`)))
                store.delete(key);
            }
            return null;
          });
          return null;
        }
        if (command === "rename_entry") {
          const from = String(args["from"]);
          const to = String(args["to"]);
          await run("readwrite", async (store) => {
            const keys = await requestOf(store.getAllKeys());
            for (const key of keys) {
              if (typeof key !== "string" || (key !== from && !key.startsWith(`${from}/`)))
                continue;
              const entry = await requestOf(store.get(key));
              if (entry) store.put(entry, `${to}${key.slice(from.length)}`);
              store.delete(key);
            }
            return null;
          });
          return null;
        }
        return null;
      },
    });
  });
  await page.reload();
  await expect(page.getByTestId("load-error")).toBeVisible();
  await expect(page.getByTestId("load-retry")).toBeVisible();
  await expect(page.getByTestId("start-game")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Settings|Настройки)$/ })).toHaveCount(0);
  // Wait for two native viewer-poll ticks: any Tauri geometry poll must have run before defaults
  // could overwrite stored settings.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          ((Reflect.get(window, "mqTauriCalls") as string[] | undefined) ?? []).filter(
            (command) => command === "viewer_window_open",
          ).length,
      ),
    )
    .toBeGreaterThanOrEqual(2);
  expect(await readEntry(page, "settings.json")).toBe(settingsBefore);
  expect(
    await page.evaluate(() => localStorage.getItem("meowquiz:journal:local:session")),
  ).toContain('"score":200');

  await page.evaluate(() => localStorage.removeItem("mq:fail-replay"));
  await page.getByTestId("load-retry").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.locator(".scoreboard")).toContainText("200");
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("meowquiz:journal:local:session")))
    .toBeNull();
  await expect.poll(() => savedText(page)).toContain('"score":200');
  await page.goto("/");
  await expect(page.getByRole("group", { name: "Команды" }).locator("output")).toHaveText("4");
});

test("quiz, session, snapshot, settings and drafts survive a browser context restart", async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tempBase(), "mq-durable-profile-"));
  const contexts: BrowserContext[] = [];
  try {
    const first = await launchProfile(dir);
    contexts.push(first);
    const page1 = await first.newPage();
    const problems1 = watchPage(page1);
    await page1.goto(`${origin}/`);
    await page1.getByTestId("open-editor").click();
    await expect(page1.getByTestId("editor-title")).toBeVisible();
    const editorUrl = page1.url();
    await page1.getByTestId("editor-title").fill("Прочный набор");
    await page1.getByTestId("editor-save").click();
    await expect(page1.getByText("Набор сохранён", { exact: true })).toBeVisible();
    await page1.getByRole("button", { name: "Меню", exact: true }).click();
    await expect(page1.getByTestId("start-game")).toBeEnabled();
    await expect(
      page1.getByTestId("quiz-select").locator("option", { hasText: "Прочный набор" }),
    ).toHaveCount(1);

    const teams = page1.getByRole("group", { name: "Команды" });
    await teams.getByRole("button").last().click();
    await expect(teams.locator("output")).toHaveText("3");
    await startGame(page1, { teams: ["Альфа", "Бета", "Гамма"], tile: "tile-0-1" });
    await page1.getByTestId("reveal-answer").click();
    await page1.getByTestId("verdict-correct").click();
    await expect(page1.getByTestId("verdict-screen")).toBeVisible();
    await expect.poll(() => savedText(page1)).toContain('"score":200');
    await expect
      .poll(async () =>
        (await keysOf(page1)).some((key) => /^session-quiz\/[a-f0-9]{64}\.json$/.test(key)),
      )
      .toBe(true);
    expect(problems1).toEqual([]);
    await first.close();

    const second = await launchProfile(dir);
    contexts.push(second);
    const page2 = await second.newPage();
    const problems2 = watchPage(page2);
    await page2.goto(`${origin}/play`);
    await expect(page2.getByTestId("board-grid")).toBeVisible();
    await expect(page2.locator(".scoreboard")).toContainText("200");
    const stored = JSON.parse((await readEntry(page2, "session.json")) ?? "{}") as {
      checkpoint?: { quizRevision?: string };
    };
    const revision = stored.checkpoint?.quizRevision;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(
      JSON.parse((await readEntry(page2, `session-quiz/${String(revision)}.json`)) ?? "{}"),
    ).toMatchObject({ schema: 1, revision });
    await page2.goto(`${origin}/`);
    await expect(
      page2.getByTestId("quiz-select").locator("option", { hasText: "Прочный набор" }),
    ).toHaveCount(1);
    await expect(page2.getByRole("group", { name: "Команды" }).locator("output")).toHaveText("3");

    await page2.goto(editorUrl);
    await expect(page2.getByTestId("editor-title")).toBeVisible();
    await expect(page2.getByTestId("editor-title")).toHaveValue("Прочный набор");
    await page2.getByTestId("editor-question-0").fill("Черновик после перезапуска");
    await expect(page2.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
    expect(problems2).toEqual([]);
    await second.close();

    const third = await launchProfile(dir);
    contexts.push(third);
    const page3 = await third.newPage();
    const problems3 = watchPage(page3);
    await page3.goto(editorUrl);
    const prompt = page3.getByRole("dialog", { name: "Восстановить черновик?" });
    await expect(prompt).toBeVisible();
    await prompt.getByRole("button", { name: "Восстановить", exact: true }).click();
    await expect(page3.getByTestId("editor-question-0")).toHaveValue("Черновик после перезапуска");
    expect(problems3).toEqual([]);
    await third.close();
  } finally {
    await Promise.allSettled(
      contexts.map(async (context) => {
        try {
          await context.close();
        } catch (error) {
          void error;
        }
      }),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGKILL of the browser process after a committed score preserves the game", async () => {
  test.setTimeout(60_000);
  const dir = mkdtempSync(join(tempBase(), "mq-durable-kill-"));
  let first: Awaited<ReturnType<typeof launchRawChromium>> | null = null;
  let second: Awaited<ReturnType<typeof launchRawChromium>> | null = null;
  try {
    first = await launchRawChromium(dir);
    const problems: string[] = [];
    problems.push(...watchPage(first.page));
    await first.page.goto(`${origin}/`);
    await expect(first.page.getByTestId("start-game")).toBeEnabled();
    await first.page.getByTestId("start-game").click();
    await first.page.getByTestId("team-name-0").fill("Альфа");
    await first.page.getByTestId("team-name-1").fill("Бета");
    await first.page.getByTestId("start-quiz").click();
    await expect(first.page.getByTestId("board-grid")).toBeVisible();
    await first.page.getByTestId("tile-0-1").click();
    await expect(first.page.getByTestId("question-stage")).toBeVisible();
    await first.page.getByTestId("reveal-answer").click();
    await first.page.getByTestId("verdict-correct").click();
    await expect(first.page.getByTestId("verdict-screen")).toBeVisible();
    await expect.poll(() => savedText(first.page)).toContain('"score":200');

    const exited = new Promise<void>((resolve) => first?.child.once("exit", () => resolve()));
    first.child.kill("SIGKILL");
    await exited;
    await first.close();
    first = null;

    second = await launchRawChromium(dir);
    problems.push(...watchPage(second.page));
    await second.page.goto(`${origin}/play`);
    await expect(second.page.getByTestId("board-grid")).toBeVisible();
    await expect(second.page.locator(".scoreboard")).toContainText("200");
    expect(problems).toEqual([]);
  } finally {
    if (first) {
      first.child.kill("SIGKILL");
      await first.close();
    }
    if (second) {
      second.child.kill("SIGKILL");
      await second.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
