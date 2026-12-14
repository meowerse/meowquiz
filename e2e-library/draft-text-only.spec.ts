import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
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

async function signOutWithDraft(page: Page) {
  await openPanel(page);
  await page.getByTestId("library-signout").click();
  await expect(page.getByTestId("signout-unsynced")).toBeVisible();
  await expect(page.getByTestId("signout-confirm")).toHaveCount(0);
}

test("a rejected image edit survives a restart, remote revision and independent device copy", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  const problems: string[] = [];
  watchErrors(page, problems);
  const sub = "draft-image";
  const title = "Исходный набор";
  await signIn(page, sub);
  await createQuiz(page, title, "Сохранённый текст");
  await openPanel(page);
  await page.getByTestId("library-panel").getByLabel(title).check();
  await page.getByTestId("library-import").click();
  await expect(page.getByText("Добавлено в облако", { exact: false })).toBeVisible();
  await closePanel(page);
  await syncNow(page);
  await cloudView(page);
  await expect.poll(() => titles(page)).toEqual([title]);
  await page.getByTestId("open-editor").click();
  const question = page.getByTestId("editor-question-1");
  await expect(question).toHaveValue("Сохранённый текст");
  await expect(
    page.locator(".editor-question").nth(1).getByRole("button", { name: "Добавить изображение" }),
  ).toBeDisabled();
  const text = "Несохранённое изменение [[img:photo.png]]";
  await page.getByTestId("editor-title").fill("Мой черновик");
  await question.fill(text);
  await page.getByTestId("editor-save").click();
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Не удалось сохранить");

  // Older builds allowed attaching an image before rejecting the save. Reproduce their disk state.
  await page.evaluate(
    async (png) => {
      const key = Object.keys(localStorage).find((k) => k.startsWith("meowquiz:editor-draft:"));
      if (!key) throw new Error("missing recovery journal");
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
    [...(await readFile(IMAGE))],
  );
  await page.close();

  const other = await browser.newPage({ baseURL, locale: "ru-RU" });
  watchErrors(other, problems);
  await signIn(other, sub);
  await cloudView(other);
  await expect.poll(() => titles(other)).toEqual([title]);
  await editQuiz(other, title, "С другого устройства");
  await syncNow(other);
  await other.close();

  const next = await context.newPage();
  watchErrors(next, problems);
  await next.goto("/");
  await cloudView(next);
  await syncNow(next);
  await next.getByTestId("open-editor").click();
  await expect(next.getByTestId("editor-question-1")).toHaveValue("С другого устройства");
  await next
    .getByRole("dialog", { name: "Восстановить черновик?" })
    .getByRole("button", { name: "Восстановить", exact: true })
    .click();
  await expect(next.getByTestId("editor-question-1")).toHaveValue(text);
  await expect(next.locator(".editor-question").nth(1).locator("img")).toBeVisible();
  await next.close();

  const menu = await context.newPage();
  watchErrors(menu, problems);
  await menu.goto("/");
  await signOutWithDraft(menu);
  // A failed device write must not remove the source or complete sign-out.
  await menu.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (typeof key === "string" && key.startsWith("media/")) {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("quota", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await menu.getByTestId("signout-keepcopy").click();
  await expect(menu.getByTestId("signout-dialog").getByRole("alert")).toBeVisible();
  await menu.getByTestId("signout-keepcopy").click();
  await expect(menu.getByTestId("library-signin")).toBeVisible();
  await menu.reload();
  await expect.poll(() => titles(menu)).toContain("Мой черновик");
  await menu.getByTestId("quiz-select").selectOption({ label: "Мой черновик · черновик" });
  await menu.getByTestId("open-editor").click();
  await expect(menu.getByTestId("editor-question-1")).toHaveValue(text);
  await expect(menu.locator(".editor-question").nth(1).locator("img")).toBeVisible();
  expect(
    await menu.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.startsWith("meowquiz:editor-draft:")),
    ),
  ).toEqual([]);
  expect((await serverLog(menu, true)).filter((line) => line.includes("/media/"))).toEqual([]);
  expect(problems).toEqual([]);
});

test("an unsaved new draft is locked to the returning account", async ({ page, context }) => {
  await signIn(page, "draft-owner");
  await cloudView(page);
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByTestId("editor-title").fill("Только владельцу");
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Сохранено на устройстве");
  await page.close();

  const next = await context.newPage();
  await next.goto("/");
  await signOutWithDraft(next);
  await next.getByTestId("signout-keeplocked").click();
  await expect(next.getByTestId("library-signin")).toBeVisible();
  await signIn(next, "draft-stranger");
  await cloudView(next);
  await openPanel(next);
  await next.getByTestId("library-signout").click();
  await next.getByTestId("signout-confirm").click();
  await expect(next.getByTestId("library-signin")).toBeVisible();
  await signIn(next, "draft-owner");
  await cloudView(next);
  await next.getByTestId("open-editor").click();
  await next
    .getByRole("dialog", { name: "Восстановить черновик?" })
    .getByRole("button", { name: "Восстановить", exact: true })
    .click();
  await expect(next.getByTestId("editor-title")).toHaveValue("Только владельцу");
});

test("removing the final locked account closes the panel and removes the empty action", async ({
  page,
  context,
}) => {
  await signIn(page, "remove-last");
  await cloudView(page);
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByTestId("editor-title").fill("Черновик");
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Сохранено на устройстве");
  await page.close();
  const next = await context.newPage();
  await next.goto("/");
  await signOutWithDraft(next);
  await next.getByTestId("signout-keeplocked").click();
  await expect(next.getByTestId("library-signin")).toBeVisible();
  await openPanel(next);
  await next
    .getByTestId("library-locked")
    .getByRole("button", { name: "Удалить с устройства" })
    .click();
  await next.getByRole("alertdialog").getByRole("button", { name: "Удалить с устройства" }).click();
  await expect(next.getByTestId("library-panel")).toBeHidden();
  await expect(next.getByTestId("library-open")).toHaveCount(0);
});
