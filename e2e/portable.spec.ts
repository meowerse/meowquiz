import { expect, test } from "./fixtures";

test("a portable backup restores quizzes and settings in a fresh profile", async ({ browser }) => {
  const source = await browser.newContext();
  const page = await source.newPage();
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByRole("button", { name: "Светлая" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Готово" }).click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Настройки" }).click();

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-backup").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^meowquiz-backup-\d{4}-\d{2}-\d{2}\.mquiz$/);
  const path = await download.path();
  expect(path).not.toBeNull();
  if (!path) throw new Error("download path missing");

  await page.getByRole("button", { name: "Готово" }).click();

  const target = await browser.newContext();
  const fresh = await target.newPage();
  await fresh.goto("/");
  await expect(fresh.getByTestId("start-game")).toBeEnabled();
  await fresh.getByRole("button", { name: "Настройки" }).click();
  await fresh.getByTestId("restore-input").setInputFiles(path);
  await expect(fresh.getByText(/Восстановлено: 1 набор/)).toBeVisible();
  await fresh.getByRole("button", { name: "Готово" }).click();

  await expect(fresh.locator("html")).toHaveAttribute("data-theme", "light");
  await fresh.getByTestId("start-game").click();
  await expect(fresh.getByTestId("team-name-0")).toBeVisible();
  await fresh.getByRole("button", { name: "Назад" }).click();
  const options = await fresh.getByTestId("quiz-select").locator("option").count();
  expect(options).toBeGreaterThanOrEqual(1);

  await source.close();
  await target.close();
});

test("restoring a random zip is rejected without touching the library", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByTestId("restore-input").setInputFiles({
    name: "broken.mquiz",
    mimeType: "application/zip",
    buffer: Buffer.from("not a zip"),
  });
  await expect(page.getByText("Не удалось прочитать ZIP-архив")).toBeVisible();
  await page.getByRole("button", { name: "Готово" }).click();
  await expect(page.getByTestId("start-game")).toBeEnabled();
});
