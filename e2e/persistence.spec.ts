import { expect, openMenu, test } from "./fixtures";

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
