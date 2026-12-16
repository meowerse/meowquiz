import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Harness from "./storage-harness";
import { expect, openMenu, savedText, startGame, test } from "./fixtures";

const stepper = (page: import("@playwright/test").Page) =>
  page.getByRole("group", { name: "Команды" });

test.describe("settings persistence", () => {
  test("several rapid changes then an immediate reload keep the final value", async ({ page }) => {
    await openMenu(page);
    const group = stepper(page);
    const plus = group.getByRole("button").last();
    for (let i = 0; i < 10; i += 1) await plus.click();
    await group.getByRole("button").first().click();
    await plus.click();
    await expect(group.locator("output")).toHaveText("12");
    await page.reload();
    await expect(stepper(page).locator("output")).toHaveText("12");
  });

  test("switching page while a write is pending loses nothing", async ({ page }) => {
    await openMenu(page);
    await stepper(page).getByRole("button").last().click();
    await expect(stepper(page).locator("output")).toHaveText("3");
    await page.getByTestId("start-game").click();
    await expect(page.getByTestId("team-name-2")).toBeVisible();
    await page.reload();
    await expect(stepper(page).locator("output")).toHaveText("3");
  });

  test("a failing disk is reported honestly, then the retry commits", async ({ page }) => {
    await openMenu(page);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      (window as unknown as { failPuts: boolean }).failPuts = true;
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if ((window as unknown as { failPuts: boolean }).failPuts) {
          throw new DOMException("quota", "QuotaExceededError");
        }
        return put.apply(this, args);
      };
    });
    await stepper(page).getByRole("button").last().click();
    await expect(
      page.getByRole("status").filter({ hasText: "Не сохранено на диск" }),
    ).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { failPuts: boolean }).failPuts = false;
    });
    await stepper(page).getByRole("button").last().click();
    await expect(page.getByRole("status").filter({ hasText: "Не сохранено на диск" })).toBeHidden();
    await page.reload();
    await expect(stepper(page).locator("output")).toHaveText("4");
  });
});

test.describe("local editor drafts", () => {
  test("an abrupt close recovers edits; discard keeps the stored quiz", async ({
    page,
    context,
  }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    const original = await page.getByTestId("editor-title").inputValue();
    const url = page.url();
    await page.getByTestId("editor-title").fill("Черновик после сбоя");
    await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
    // Closing without runBeforeUnload models a discarded tab: no explicit quiz save.
    await page.close();
    const tab = await context.newPage();
    await tab.goto(url);
    const recover = tab.getByRole("dialog", { name: "Восстановить черновик?" });
    await expect(recover).toBeVisible();
    await recover.getByRole("button", { name: "Восстановить", exact: true }).click();
    await expect(tab.getByTestId("editor-title")).toHaveValue("Черновик после сбоя");
    await tab.close();
    const again = await context.newPage();
    await again.goto(url);
    await again
      .getByRole("dialog", { name: "Восстановить черновик?" })
      .getByRole("button", { name: "Удалить черновик" })
      .click();
    await expect(again.getByTestId("editor-title")).toHaveValue(original);
    await again.reload();
    await expect(again.getByRole("dialog", { name: "Восстановить черновик?" })).toBeHidden();
    await expect(again.getByTestId("editor-title")).toHaveValue(original);
  });

  test("Esc on the recovery prompt keeps the draft", async ({ page, context }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    const url = page.url();
    await page
      .locator(".editor-question")
      .nth(1)
      .getByRole("button", { name: "Добавить изображение" })
      .click();
    await page.getByTestId("question-image-input").setInputFiles("fixtures/pixel.png");
    await expect(page.getByText("Изображение добавлено", { exact: true })).toBeVisible();
    const withImage = await page.getByTestId("editor-question-1").inputValue();
    await page.getByTestId("editor-title").fill("Черновик после Esc");
    await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
    await page.close();
    const tab = await context.newPage();
    await tab.goto(url);
    const prompt = tab.getByRole("dialog", { name: "Восстановить черновик?" });
    await expect(prompt).toBeVisible();
    await tab.keyboard.press("Escape");
    await expect(prompt).toBeHidden();
    await expect(tab.getByTestId("editor-title")).not.toHaveValue("Черновик после Esc");
    await expect(tab.getByTestId("editor-save")).toBeDisabled();
    await expect(tab.locator(".editor-grid")).toHaveAttribute("inert", "");
    await tab.keyboard.press("Control+s");
    await tab.getByTestId("resume-recovery").click();
    await expect(prompt).toBeVisible();
    await tab.keyboard.press("Escape");
    // The draft survived the dismissal: reopening offers it again.
    await tab.reload();
    await expect(prompt).toBeVisible();
    // Enter activates the focused Recover button, never Discard.
    await tab.keyboard.press("Enter");
    await expect(tab.getByTestId("editor-title")).toHaveValue("Черновик после Esc");
    await expect(tab.getByTestId("editor-question-1")).toHaveValue(withImage);
    await expect(tab.getByTestId("editor-save")).toBeEnabled();
  });

  test("a failed Save on exit stays in the editor and never discards changes", async ({ page }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    const question = page.getByTestId("editor-question-0");
    const edit = "Должно остаться после ошибки";
    await question.fill(edit);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
        if (this.name === "files" && typeof key === "string" && key.startsWith("quizzes/")) {
          IDBObjectStore.prototype.put = put;
          throw new DOMException("quota", "QuotaExceededError");
        }
        return put.call(this, value, key);
      };
    });
    await page.getByRole("button", { name: "Меню", exact: true }).click();
    await page.getByTestId("editor-leave-save").click();
    await expect(page.getByTestId("editor-draft-status")).toHaveText("Не удалось сохранить");
    await expect(question).toHaveValue(edit);
    await page.getByRole("button", { name: "Повторить", exact: true }).click();
    await expect(page.getByText("Набор сохранён", { exact: true })).toBeVisible();
    await page.reload();
    await expect(question).toHaveValue(edit);
    await expect(page.getByRole("dialog", { name: "Восстановить черновик?" })).toHaveCount(0);
  });

  test("a failed quiz save keeps a recoverable draft and offers retry", async ({
    page,
    context,
  }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    const url = page.url();
    await page.getByTestId("editor-title").fill("Не потерять при ошибке");
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException("quota", "QuotaExceededError");
      };
    });
    await page.getByTestId("editor-save").click();
    await expect(page.getByTestId("editor-draft-status")).toHaveText("Не удалось сохранить");
    await expect(page.getByRole("button", { name: "Повторить", exact: true })).toBeVisible();
    await page.close();
    const tab = await context.newPage();
    await tab.goto(url);
    await tab
      .getByRole("dialog", { name: "Восстановить черновик?" })
      .getByRole("button", { name: "Восстановить", exact: true })
      .click();
    await expect(tab.getByTestId("editor-title")).toHaveValue("Не потерять при ошибке");
    await tab.getByTestId("editor-save").click();
    await expect(tab.getByText("Набор сохранён", { exact: true })).toBeVisible();
    await tab.reload();
    await expect(tab.getByRole("dialog", { name: "Восстановить черновик?" })).toBeHidden();
    await expect(tab.getByTestId("editor-title")).toHaveValue("Не потерять при ошибке");
  });
});

test("IndexedDB CAS serializes separate tabs, keeps equal stamps, and tombstones reject stale copies", async ({
  page,
  context,
}) => {
  const harnessDir = mkdtempSync(join(tmpdir(), "mq-persistence-"));
  execFileSync("bun", [
    "build",
    "e2e/storage-harness.ts",
    "--outfile",
    join(harnessDir, "persistence-harness.js"),
    "--target",
    "browser",
  ]);
  const body = readFileSync(join(harnessDir, "persistence-harness.js"), "utf8");
  await context.route("**/persistence-harness.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body }),
  );
  await openMenu(page);
  const other = await context.newPage();
  // Same origin and storage, but NOT the app: a second app tab waits for the host lock and would
  // win it the moment `page` navigates (reload releases the lock), breaking startGame() below.
  await other.goto("/sw.js");
  const modulePath = "/persistence-harness.js";
  const first = await page.evaluate(async (url) => {
    const h = (await import(url)) as typeof Harness;
    // Every conditional put must follow a get in the very same readwrite transaction.
    const seen = new WeakSet<IDBTransaction>();
    const get = IDBObjectStore.prototype.get;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.get = function (...args: Parameters<typeof get>) {
      if (this.transaction.mode === "readwrite") seen.add(this.transaction);
      return get.apply(this, args);
    };
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      if (args[1] === "cas-test/settings.json" && !seen.has(this.transaction))
        throw new Error("CAS put without transactional get");
      return put.apply(this, args);
    };
    return h.write(200, "newer");
  }, modulePath);
  expect(first).toBe(true);
  expect(
    await other.evaluate(
      async (url) => ((await import(url)) as typeof Harness).write(100, "older landing last"),
      modulePath,
    ),
  ).toBe(false);
  expect(
    await other.evaluate(
      async (url) => ((await import(url)) as typeof Harness).write(200, "equal"),
      modulePath,
    ),
  ).toBe(false);
  expect(
    await page.evaluate(async (url) => ((await import(url)) as typeof Harness).read(), modulePath),
  ).toContain('"value":"newer"');
  await page.evaluate(async (url) => ((await import(url)) as typeof Harness).begin(), modulePath);
  await other.evaluate(async (url) => ((await import(url)) as typeof Harness).load(), modulePath);
  await page.evaluate(async (url) => ((await import(url)) as typeof Harness).remove(), modulePath);
  expect(
    await other.evaluate(
      async (url) => ((await import(url)) as typeof Harness).saveHeld(),
      modulePath,
    ),
  ).toBe(false);
  expect(
    await page.evaluate(
      async (url) => ((await import(url)) as typeof Harness).status(),
      modulePath,
    ),
  ).toEqual({ game: null, stamp: 200 });
  expect(
    await page.evaluate(async (url) => ((await import(url)) as typeof Harness).fresh(), modulePath),
  ).toBe(true);
  expect(
    await other.evaluate(
      async (url) => ((await import(url)) as typeof Harness).saveHeld(),
      modulePath,
    ),
  ).toBe(false);
  // A real resume-card delete also survives a later save from the other tab's held copy.
  await startGame(page);
  await other.evaluate(
    async (url) => ((await import(url)) as typeof Harness).captureRoot(),
    modulePath,
  );
  await page.goto("/");
  await expect(page.getByTestId("resume-game")).toBeVisible();
  await page.getByTestId("delete-saved").click();
  await page.getByRole("button", { name: "Удалить игру", exact: true }).click();
  await expect
    .poll(() =>
      other.evaluate(
        async (url) => ((await import(url)) as typeof Harness).rootDeleted(),
        modulePath,
      ),
    )
    .toBe(true);
  expect(
    await other.evaluate(
      async (url) => ((await import(url)) as typeof Harness).saveRootHeld(),
      modulePath,
    ),
  ).toBe(false);
  await page.reload();
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await expect(page.getByTestId("resume-game")).toBeHidden();
  await other.close();
  rmSync(harnessDir, { recursive: true, force: true });
});

test("a saved game persists a compact checkpoint and a separate immutable quiz snapshot", async ({
  page,
}) => {
  await startGame(page);
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await expect.poll(() => savedText(page)).toContain('"checkpoint":{"version":1');
  const stored = await page.evaluate(
    () =>
      new Promise<{ session: string; snapshots: string[]; snapshot: string }>((resolve, reject) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const db = open.result;
          const tx = db.transaction("files", "readonly");
          const store = tx.objectStore("files");
          const keys = store.getAllKeys();
          keys.addEventListener("error", () => reject(keys.error));
          keys.addEventListener("success", () => {
            const snapshots = (keys.result as string[]).filter((key) =>
              key.startsWith("session-quiz/"),
            );
            const get = store.get("session.json");
            get.addEventListener("error", () => reject(get.error));
            get.addEventListener("success", () => {
              const session = (get.result as { text?: string } | undefined)?.text ?? "";
              const snapshotKey = snapshots[0];
              const snap = snapshotKey ? store.get(snapshotKey) : null;
              if (!snap) {
                db.close();
                resolve({ session, snapshots, snapshot: "" });
                return;
              }
              snap.addEventListener("error", () => reject(snap.error));
              snap.addEventListener("success", () => {
                const snapshot = (snap.result as { text?: string } | undefined)?.text ?? "";
                db.close();
                resolve({ session, snapshots, snapshot });
              });
            });
          });
        });
      }),
  );
  const parsed = JSON.parse(stored.session) as {
    checkpoint?: Record<string, unknown>;
    quiz?: unknown;
  };
  expect(parsed.checkpoint).toBeDefined();
  expect(parsed.quiz).toBeUndefined();
  expect(stored.session).not.toContain('"themes"');
  expect(stored.snapshots).toHaveLength(1);
  const revision = parsed.checkpoint?.["quizRevision"];
  expect(stored.snapshots[0]).toBe(`session-quiz/${String(revision)}.json`);
  expect(stored.snapshot).toContain('"quiz"');
  expect(stored.snapshot).toContain('"revision"');
  await page.reload();
  await expect(page.getByTestId("question-stage")).toBeVisible();
});
