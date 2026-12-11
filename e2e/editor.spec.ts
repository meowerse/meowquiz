import { expect, test } from "./fixtures";

test("the editor saves a draft and it survives a reload", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  await page.getByTestId("editor-title").fill("Мой тест");
  await page.getByTestId("editor-question-1").fill("Столица Франции?");
  await page.getByTestId("editor-answer-1").fill("Париж");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();

  await page.getByRole("button", { name: "Меню" }).click();
  await expect(page.getByTestId("quiz-select")).toBeVisible();
  await expect(
    page.getByTestId("quiz-select").locator("option", { hasText: "Мой тест" }),
  ).toHaveCount(1);

  await page.reload();
  await expect(
    page.getByTestId("quiz-select").locator("option", { hasText: "Мой тест" }),
  ).toHaveCount(1);
});

test("draft validation and delete confirmation are reachable", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  await page.getByTestId("editor-new").click();
  await expect(page.getByText("Черновик", { exact: true })).toBeVisible();
  await page.getByTestId("editor-title").fill("Удаляемый");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();

  await page.getByRole("button", { name: "Удалить набор" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("button", { name: "Отмена" })).toBeFocused();
  await page.getByRole("button", { name: "Подтвердить" }).click();
  await expect(page.getByText("Набор удалён")).toBeVisible();
});

test("re-selecting the open quiz keeps unsaved edits", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  const title = page.getByTestId("editor-title");
  await expect(title).toBeVisible();
  await title.fill("Несохранённый");
  const active = page.locator("[data-testid=editor-list] .quiz-list-item.is-active");
  await expect(active).toHaveCount(1);
  await active.click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(title).toHaveValue("Несохранённый");
});
