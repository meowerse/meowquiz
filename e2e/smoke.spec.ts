import { expect, test } from "@playwright/test";

test("app shell renders the landing screen", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await expect(page.getByRole("button", { name: "Начать игру" })).toBeVisible();
});

test("primary action is at least 44px tall", async ({ page }) => {
  await page.goto("/");
  const button = page.getByRole("button", { name: "Начать игру" });
  const box = await button.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
});
