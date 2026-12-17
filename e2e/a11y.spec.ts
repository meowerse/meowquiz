import AxeBuilder from "@axe-core/playwright";
import { expect, openMenu, openSettings, settled, startGame, test } from "./fixtures";

test("menu has no WCAG A/AA violations", async ({ page }) => {
  await openMenu(page);
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});

test("viewer waiting screen has no WCAG A/AA violations", async ({ page }) => {
  await page.goto("/viewer");
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});

test("board and question have no WCAG A/AA violations", async ({ page, context }) => {
  await startGame(page);
  await settled(page);
  const question = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(question.violations).toEqual([]);

  await page.getByRole("button", { name: "К полю" }).click();
  await settled(page);
  const board = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(board.violations).toEqual([]);

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  await settled(viewer);
  const projector = await new AxeBuilder({ page: viewer })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(projector.violations).toEqual([]);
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

test("Quiet light editor, host note and results are axe-clean", async ({ page }) => {
  await openMenu(page);
  await openSettings(page, "general");
  await page.getByRole("button", { name: "Светлая" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  await settled(page);
  const editor = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(editor.violations).toEqual([]);

  await page.getByTestId("editor-notes-0-0").fill("Не говорить вслух");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await page.getByRole("button", { name: "Меню" }).click();

  await startGame(page, { tile: "tile-0-0" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByTestId("reveal-answer").click();
  await expect(page.getByTestId("host-notes")).toContainText("Не говорить вслух");
  await settled(page);
  const note = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(note.violations).toEqual([]);

  await page.getByTestId("verdict-correct").click();
  await expect(page.getByRole("dialog", { name: "Верно" })).toBeVisible();
  await page.getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByRole("button", { name: "Изменить счёт" }).click();
  const scores = page.getByRole("dialog", { name: "Счёт" });
  await scores.getByRole("button", { name: "Завершить игру" }).click();
  await page.getByRole("button", { name: "Завершить", exact: true }).click();
  await expect(page.getByTestId("results")).toBeVisible();
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});
