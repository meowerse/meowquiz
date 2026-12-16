import { expect, startGame, test } from "./fixtures";

test("host adjusts a score and can finish the game early", async ({ page }) => {
  await startGame(page);
  await page.getByRole("button", { name: "К полю" }).click();
  await page.getByRole("button", { name: "Изменить счёт" }).click();

  const scores = page.getByRole("dialog", { name: "Счёт" });
  await expect(scores).toBeVisible();
  await scores.getByRole("button", { name: "Плюс 100: Альфа" }).click();
  await expect(scores.locator(".score-edit-value").first()).toContainText("100");

  await scores.getByRole("button", { name: "Завершить игру" }).click();
  await page.getByRole("button", { name: "Завершить", exact: true }).click();
  await expect(page.getByTestId("results")).toBeVisible();
  await expect(page.getByTestId("results")).toContainText("100");
});
