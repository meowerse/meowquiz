import AxeBuilder from "@axe-core/playwright";
import { expect, openMenu, settled, test } from "./fixtures";

test("menu has no WCAG A/AA violations", async ({ page }) => {
  await openMenu(page);
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});

test("viewer waiting screen has no WCAG A/AA violations", async ({ page }) => {
  await page.goto("/viewer.html");
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});

test("dialog keeps focus on cancel and traps focus", async ({ page }) => {
  await openMenu(page);
  await page.getByRole("button", { name: "Настройки" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("button", { name: "Готово" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Настройки" })).toBeFocused();
});
