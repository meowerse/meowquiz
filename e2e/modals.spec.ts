import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, openMenu, openSettings, settled, startGame, test } from "./fixtures";

const settings = (page: Page) => page.getByRole("dialog", { name: "Настройки" });
const keys = (page: Page) => page.getByRole("dialog", { name: "Горячие клавиши" });
const reset = (page: Page) => page.getByRole("alertdialog", { name: "Сбросить настройки?" });
const openSettingsButton = (page: Page) => page.getByRole("button", { name: "Настройки" });

/** A point on the scrim, outside every panel (the dialogs are centred and narrower than 1280). */
const scrim = { x: 8, y: 8 };

test.describe("modal behaviour", () => {
  test("a backdrop click closes Settings and focus returns to the opener", async ({ page }) => {
    await openMenu(page);
    await openSettingsButton(page).click();
    await expect(settings(page)).toBeVisible();
    await page.mouse.click(scrim.x, scrim.y);
    await expect(settings(page)).toBeHidden();
    await expect(openSettingsButton(page)).toBeFocused();
  });

  test("Esc closes Settings; a click inside the panel does not", async ({ page }) => {
    await openMenu(page);
    await openSettingsButton(page).click();
    await settings(page).getByRole("heading", { name: "Настройки" }).click();
    await expect(settings(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings(page)).toBeHidden();
    await expect(openSettingsButton(page)).toBeFocused();
  });

  test("a drag that starts inside the panel and ends on the backdrop does not close it", async ({
    page,
  }) => {
    await openMenu(page);
    await openSettings(page, "game");
    const field = page.getByTestId("timer-seconds");
    const box = await field.boundingBox();
    if (!box) throw new Error("timer select has no box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(scrim.x, scrim.y, { steps: 6 });
    await page.mouse.up();
    await expect(settings(page)).toBeVisible();
    // And the reverse: pressing on the backdrop then releasing inside the panel keeps it open.
    await page.mouse.move(scrim.x, scrim.y);
    await page.mouse.down();
    await page.mouse.move(box.x + 4, box.y + 4, { steps: 6 });
    await page.mouse.up();
    await expect(settings(page)).toBeVisible();
  });

  test("a confirm closes on the backdrop without confirming; only the top dialog closes", async ({
    page,
  }) => {
    await openMenu(page);
    await openSettings(page, "data");
    await page.getByRole("button", { name: "Сбросить настройки" }).click();
    await expect(reset(page)).toBeVisible();
    await expect(reset(page)).toHaveAttribute("aria-describedby", /.+/);
    await page.mouse.click(scrim.x, scrim.y);
    await expect(reset(page)).toBeHidden();
    await expect(settings(page)).toBeVisible();
    // Esc over the same stack closes the confirm first, then Settings.
    await page.getByRole("button", { name: "Сбросить настройки" }).click();
    await expect(reset(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(reset(page)).toBeHidden();
    await expect(settings(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings(page)).toBeHidden();
  });

  test("the shortcuts sheet closes alone, on the backdrop and on Esc", async ({ page }) => {
    await openMenu(page);
    await openSettings(page, "game");
    await page.getByRole("button", { name: /Горячие клавиши/ }).click();
    await expect(keys(page)).toBeVisible();
    await page.mouse.click(scrim.x, scrim.y);
    await expect(keys(page)).toBeHidden();
    await expect(settings(page)).toBeVisible();
    await page.getByRole("button", { name: /Горячие клавиши/ }).click();
    await expect(keys(page).getByRole("button", { name: "Закрыть" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(keys(page)).toBeHidden();
    await expect(settings(page)).toBeVisible();
  });

  test("the score dialog and its finish confirm stack and close one at a time", async ({
    page,
  }) => {
    await startGame(page);
    await page.getByRole("button", { name: "К полю" }).click();
    await page.getByRole("button", { name: "Изменить счёт" }).click();
    const scores = page.getByRole("dialog", { name: "Счёт" });
    await scores.getByRole("button", { name: "Завершить игру" }).click();
    const finish = page.getByRole("alertdialog");
    await expect(finish).toBeVisible();
    await page.mouse.click(scrim.x, scrim.y);
    await expect(finish).toBeHidden();
    await expect(scores).toBeVisible();
    await page.mouse.click(scrim.x, scrim.y);
    await expect(scores).toBeHidden();
    await expect(page.getByRole("button", { name: "Изменить счёт" })).toBeFocused();
  });

  test("Settings ignores the backdrop and Esc while a restore is in flight", async ({ page }) => {
    // Hold the file read the restore awaits, so "in progress" is deterministic.
    await page.addInitScript(() => {
      const w = window as unknown as { releaseRead: () => void };
      const gate = new Promise<void>((resolve) => (w.releaseRead = resolve));
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        await gate;
        return read.call(this);
      };
    });
    await openMenu(page);
    await openSettings(page, "data");
    await page.getByTestId("restore-input").setInputFiles({
      name: "x.mquiz",
      mimeType: "application/zip",
      buffer: Buffer.from("not a backup"),
    });
    await expect(page.getByTestId("export-backup")).toBeDisabled();
    await page.mouse.click(scrim.x, scrim.y);
    await expect(settings(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings(page)).toBeVisible();
    await page.evaluate(() => (window as unknown as { releaseRead: () => void }).releaseRead());
    await expect(page.getByTestId("export-backup")).toBeEnabled();
    await page.mouse.click(scrim.x, scrim.y);
    await expect(settings(page)).toBeHidden();
  });

  test("Settings and a destructive confirm over it are axe-clean and labelled", async ({
    page,
  }) => {
    await openMenu(page);
    await openSettings(page, "data");
    await page.getByRole("button", { name: "Сбросить настройки" }).click();
    await expect(reset(page)).toBeVisible();
    await settled(page);
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(result.violations).toEqual([]);
    await expect(reset(page)).toHaveAccessibleDescription(/.+/);
  });
});
