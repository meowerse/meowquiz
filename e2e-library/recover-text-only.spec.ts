import { readFile } from "node:fs/promises";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  closePanel,
  cloudView,
  createQuiz,
  editQuiz,
  IMAGE,
  openPanel,
  serverLog,
  signIn,
  syncNow,
  titles,
  watchErrors,
} from "./helpers";

test.skip(process.env["VITE_MQ_TEXT_ONLY"] !== "1", "Requires the text-only library build");

const problems: string[] = [];
test.beforeEach(({ context, page }) => {
  problems.length = 0;
  watchErrors(page, problems);
  context.on("page", (tab) => watchErrors(tab, problems));
});
test.afterEach(() => {
  expect(problems).toEqual([]);
});

const title = "Сохранённый набор";
const question = (page: Page) => page.getByTestId("editor-question-1");
const prompt = (page: Page) => page.getByRole("dialog", { name: "Восстановить черновик?" });
const recover = (page: Page) =>
  prompt(page).getByRole("button", { name: "Восстановить", exact: true }).click();
const journalKeys = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("meowquiz:editor-draft:")),
  );

async function openSaved(page: Page, sub: string) {
  await signIn(page, sub);
  await createQuiz(page, title, "Исходный текст");
  await openPanel(page);
  await page.getByTestId("library-panel").getByLabel(title).check();
  await page.getByTestId("library-import").click();
  await expect(page.getByText("Добавлено в облако", { exact: false })).toBeVisible();
  await closePanel(page);
  await syncNow(page);
  await cloudView(page);
  await expect.poll(() => titles(page)).toEqual([title]);
  await page.getByTestId("open-editor").click();
  await expect(question(page)).toHaveValue("Исходный текст");
}

async function restart(context: BrowserContext) {
  const page = await context.newPage();
  await page.goto("/");
  await cloudView(page);
  await syncNow(page);
  await page.getByTestId("open-editor").click();
  return page;
}

test("New reoffers the unsaved quiz after Escape even when the menu opens a saved quiz", async ({
  page,
  context,
}) => {
  await openSaved(page, "recover-new");
  await page.getByTestId("editor-new").click();
  await page.getByTestId("editor-title").fill("Мой новый набор");
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
  await page.close();

  const next = await restart(context);
  await expect(next.getByTestId("editor-title")).toHaveValue(title);
  await expect(prompt(next)).toContainText("Мой новый набор");
  await next.keyboard.press("Escape");
  await expect(prompt(next)).toBeHidden();
  await next.getByTestId("editor-new").click();
  await recover(next);
  await expect(next.getByTestId("editor-title")).toHaveValue("Мой новый набор");
  await next.getByTestId("editor-save").click();
  await expect(next.getByTestId("editor-list").locator("button")).toHaveCount(2);
  expect(await journalKeys(next)).toEqual([]);
});

test("recovering a draft against an unchanged quiz updates it in place", async ({
  page,
  context,
}) => {
  await openSaved(page, "recover-same");
  await question(page).fill("Правка");
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
  await page.close();

  const next = await restart(context);
  await recover(next);
  await next.getByTestId("editor-save").click();
  await expect(next.getByText("Набор сохранён", { exact: true })).toBeVisible();
  await expect(next.getByTestId("editor-list").locator("button")).toHaveCount(1);
  await expect(question(next)).toHaveValue("Правка");
  expect(await journalKeys(next)).toEqual([]);
});

test("recovering over a remote revision saves a copy and leaves the original intact", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  const sub = "recover-revision";
  await openSaved(page, sub);
  await question(page).fill("Моя правка");
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
  await page.close();

  const other = await browser.newPage({ baseURL, locale: "ru-RU" });
  watchErrors(other, problems);
  await signIn(other, sub);
  await cloudView(other);
  await expect.poll(() => titles(other)).toEqual([title]);
  await editQuiz(other, title, "Чужая правка");
  await syncNow(other);
  await other.close();

  const next = await restart(context);
  await expect(question(next)).toHaveValue("Чужая правка");
  await recover(next);
  await expect(question(next)).toHaveValue("Моя правка");
  await next.getByTestId("editor-save").click();
  await expect(next.getByText(/черновик сохранён отдельной копией/)).toBeVisible();
  await expect(next.getByTestId("editor-list").locator("button")).toHaveCount(2);
  expect(await journalKeys(next)).toEqual([]);
  await next.getByTestId("editor-list").getByText(title, { exact: true }).click();
  await expect(question(next)).toHaveValue("Чужая правка");
  await next
    .getByTestId("editor-list")
    .getByText(/conflict/)
    .click();
  await expect(question(next)).toHaveValue("Моя правка");
});

test("a remote deletion leaves the image and journal recoverable until a new quiz saves", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  const sub = "recover-deleted";
  await openSaved(page, sub);
  const text = "Моя правка [[img:photo.png]]";
  await question(page).fill(text);
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
  const keys = await journalKeys(page);
  expect(keys).toHaveLength(1);
  // An image attached by an older editor is only in the account's media directory.
  await page.evaluate(
    async ({ key, png }) => {
      const [, , account, uid] = key.split(":");
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("success", () => resolve(open.result));
        open.addEventListener("error", () => reject(open.error));
      });
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put(
        { kind: "bytes", bytes: Uint8Array.from(png).buffer },
        `accounts/${account}/media/${uid}/photo.png`,
      );
      await new Promise<void>((resolve, reject) => {
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("abort", () => reject(tx.error));
      });
      db.close();
    },
    { key: keys[0] ?? "", png: [...(await readFile(IMAGE))] },
  );
  await page.close();

  const other = await browser.newPage({ baseURL, locale: "ru-RU" });
  watchErrors(other, problems);
  await signIn(other, sub);
  await cloudView(other);
  await expect.poll(() => titles(other)).toEqual([title]);
  await other.getByTestId("open-editor").click();
  await other.getByRole("button", { name: "Удалить набор" }).click();
  await other.getByRole("button", { name: "Подтвердить" }).click();
  await expect(other.getByText("Набор удалён", { exact: true })).toBeVisible();
  await other.getByRole("button", { name: "Меню" }).click();
  await syncNow(other);
  await serverLog(other, true);
  await other.close();

  const next = await restart(context);
  await expect(prompt(next)).toContainText(title);
  await recover(next);
  await expect(question(next)).toHaveValue(text);
  await expect(next.locator(".editor-question").nth(1).locator("img")).toBeVisible();
  await next.getByTestId("editor-title").fill("Вернуть как новый");
  await next.getByTestId("editor-save").click();
  await expect(next.getByTestId("editor-draft-status")).toHaveText("Не удалось сохранить");
  expect(await journalKeys(next)).toEqual(keys);
  await next.close();

  const again = await restart(context);
  await recover(again);
  await expect(again.getByTestId("editor-title")).toHaveValue("Вернуть как новый");
  await expect(again.locator(".editor-question").nth(1).locator("img")).toBeVisible();
  await question(again).fill("Только текст");
  await again.getByTestId("editor-save").click();
  await expect(again.getByText("Набор сохранён", { exact: true })).toBeVisible();
  expect(await journalKeys(again)).toEqual([]);
  await again.getByRole("button", { name: "Меню" }).click();
  await syncNow(again);
  await expect.poll(() => titles(again)).toEqual(["Вернуть как новый"]);
  const oldUid = keys[0]?.split(":").at(-1);
  const puts = (await serverLog(again)).filter((line) =>
    line.startsWith("PUT /api/library/v1/quizzes/"),
  );
  expect(puts).toHaveLength(1);
  expect(puts[0]).not.toContain(oldUid);
});

test("discarding a cloud draft never publishes it or modifies the synced quiz", async ({
  page,
}) => {
  await openSaved(page, "discard-draft");
  await expect(page.getByTestId("editor-load-demo")).toHaveCount(0);
  await serverLog(page, true);
  await question(page).fill("Эта правка не должна попасть в облако");
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
  expect(await journalKeys(page)).toHaveLength(1);
  await page.getByRole("button", { name: "Меню", exact: true }).click();
  await page.getByTestId("editor-leave-discard").click();
  await expect(page.getByTestId("start-game")).toBeVisible();
  await syncNow(page);
  expect(
    (await serverLog(page)).filter((line) => line.startsWith("PUT /api/library/v1/quizzes/")),
  ).toEqual([]);
  expect(await journalKeys(page)).toEqual([]);
  await page.getByTestId("open-editor").click();
  await expect(question(page)).toHaveValue("Исходный текст");
  await expect(prompt(page)).toHaveCount(0);
});
