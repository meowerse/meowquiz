import { expect, test } from "./fixtures";

test("motion preference persists and applies to the document", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByLabel("Меньше движения").check();
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.getByLabel("Меньше движения")).toBeChecked();
});
