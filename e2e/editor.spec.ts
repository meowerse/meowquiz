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

test("Undo and redo include text and structural edits and stay within the saved revision", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  const question = page.getByTestId("editor-question-0");
  const original = await question.inputValue();
  const undo = page.getByTestId("editor-undo");
  const redo = page.getByTestId("editor-redo");
  const extra = page.getByTestId("editor-option-0-4");
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();

  // A focused text field and toolbar actions participate in the same history.
  await question.fill("Изменённый вопрос");
  await question.dispatchEvent("keydown", { key: "z", code: "KeyY", ctrlKey: true });
  await expect(question).toHaveValue(original);
  await question.press("Control+Shift+z");
  await expect(question).toHaveValue("Изменённый вопрос");
  await page.getByTestId("editor-option-add-0").click();
  await expect(extra).toBeVisible();
  await undo.click();
  await expect(extra).toHaveCount(0);
  await expect(question).toHaveValue("Изменённый вопрос");
  await redo.click();
  await expect(extra).toBeVisible();
  await undo.click();

  await question.fill("Версия для сохранения");
  await expect(redo).toBeDisabled();
  await question.press("Control+s");
  await expect(page.getByText("Набор сохранён", { exact: true })).toBeVisible();
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await question.fill("Поздняя правка");
  await undo.click();
  await expect(question).toHaveValue("Версия для сохранения");
  await expect(undo).toBeDisabled();
});

test("reset restores the entire quiz to the saved baseline and clears stale recovery", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  const title = page.getByTestId("editor-title");
  const original = await title.inputValue();
  const question = page.getByTestId("editor-question-0");
  const originalQuestion = await question.inputValue();
  await title.fill("Потерянное название");
  await question.fill("Удалить все правки");
  await page.getByTestId("editor-option-add-0").click();
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
  await page.getByTestId("editor-reset").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Отмена" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(title).toHaveValue("Потерянное название");
  await page.getByTestId("editor-reset").click();
  await dialog.getByRole("button", { name: "Подтвердить" }).click();
  await expect(title).toHaveValue(original);
  await expect(question).toHaveValue(originalQuestion);
  await expect(page.getByTestId("editor-option-0-4")).toHaveCount(0);
  await page.getByRole("button", { name: "Меню" }).click();
  await expect(page.getByTestId("start-game")).toBeVisible();
  await page.reload();
  await page.getByTestId("open-editor").click();
  await expect(title).toHaveValue(original);
  await expect(page.getByRole("dialog", { name: "Восстановить черновик?" })).toHaveCount(0);
});

test("repairing a modified demo saves a fresh copy and leaves user edits intact", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  const title = page.getByTestId("editor-title");
  const question = page.getByTestId("editor-question-0");
  const original = await question.inputValue();
  const savedList = page.getByTestId("editor-list");
  await question.fill("Личная версия демо");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён", { exact: true })).toBeVisible();
  await page.getByTestId("editor-load-demo").click();
  await expect(question).toHaveValue(original);
  await expect(savedList.getByRole("button")).toHaveCount(1);
  await page.getByTestId("editor-save").click();
  await expect(title).toHaveValue("Демо-набор");
  await expect(savedList.getByRole("button")).toHaveCount(2);
  await page.reload();
  const items = savedList.getByRole("button");
  await expect(items).toHaveCount(2);
  const seen: string[] = [];
  for (let index = 0; index < 2; index += 1) {
    await items.nth(index).click();
    await expect(items.nth(index)).toHaveClass(/is-active/);
    seen.push(await question.inputValue());
  }
  expect(seen.toSorted()).toEqual(["Личная версия демо", original].toSorted());
  await expect(page.getByTestId("editor-undo")).toBeDisabled();
});
