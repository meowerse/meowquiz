import { expect, test } from "./fixtures";

test("editor authors, validates and plays a multiple-correct question with exact-set reveal", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-load-demo").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  await page.getByTestId("editor-title").fill("Мульти-игра");

  const first = page.locator(".editor-question").first();
  await first.getByRole("button", { name: "Несколько верных" }).click();
  await first.getByTestId("editor-question-0").fill("Выберите два верных варианта");
  await expect(first.locator('input[type="checkbox"]')).toHaveCount(4);
  // Converting the demo's single-choice question keeps its marked answer; clearing the set
  // makes the draft invalid and the validation list says why.
  await expect(first.locator('input[type="checkbox"]:checked')).toHaveCount(1);
  await first.getByRole("checkbox", { name: "Верный вариант 1" }).uncheck();
  await expect(page.getByText(/не отмечен ни один верный вариант/)).toBeVisible();

  const values = ["Альфа", "Бета", "Гамма", "Дельта"];
  for (const [index, value] of values.entries()) {
    await first.getByTestId(`editor-option-0-${index}`).fill(value);
  }
  await first.getByRole("checkbox", { name: "Верный вариант 1" }).check();
  await first.getByRole("checkbox", { name: "Верный вариант 3" }).check();
  await expect(first.locator('input[type="checkbox"]:checked')).toHaveCount(2);
  await expect(page.getByText(/не отмечен ни один верный вариант/)).toHaveCount(0);

  // Add and remove an option: the correct set follows the items.
  await first.getByTestId("editor-option-add-0").click();
  await first.getByTestId("editor-option-0-4").fill("Эпсилон");
  await first.getByRole("checkbox", { name: "Верный вариант 5" }).check();
  await expect(first.locator('input[type="checkbox"]:checked')).toHaveCount(3);
  await first.getByRole("button", { name: "Удалить вариант E" }).click();
  await expect(first.locator('input[type="checkbox"]')).toHaveCount(4);
  await expect(first.locator('input[type="checkbox"]:checked')).toHaveCount(2);

  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await page.getByRole("button", { name: "Меню" }).click();
  await page.getByTestId("quiz-select").selectOption({ label: "Мульти-игра" });
  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByTestId("tile-0-0").click();
  await expect(page.getByTestId("question-stage")).toContainText("Выберите два верных варианта");
  await expect(page.locator(".option-card")).toHaveCount(4);

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  await expect(viewer.locator(".option-card")).toHaveCount(4);
  await expect(viewer.locator(".option-card.is-correct")).toHaveCount(0);
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);

  // Toggle with the mouse, cancel, then select the exact set with the keyboard.
  await page.getByTestId("option-0").click();
  await expect(page.getByTestId("option-0")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("option-0").click();
  await expect(page.getByTestId("option-0")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("1");
  await page.keyboard.press("3");
  await expect(page.getByTestId("option-0")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("option-2")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("answer-panel")).toHaveCount(0);
  await expect(viewer.locator(".option-card.is-correct")).toHaveCount(0);

  await page.getByTestId("reveal-answer").click();
  await expect(viewer.locator(".option-card.is-correct")).toHaveCount(2);
  await expect(viewer.getByTestId("viewer-option-0")).toHaveClass(/is-correct/);
  await expect(viewer.getByTestId("viewer-option-2")).toHaveClass(/is-correct/);
  await expect(viewer.locator(".option-card.is-wrong")).toHaveCount(0);
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(viewer.getByTestId("viewer-option-verdict-0")).toContainText("Верно");
  await expect(viewer.getByTestId("viewer-option-verdict-2")).toContainText("Верно");
  await expect(page.getByTestId("multi-picked-verdict")).toHaveText("Набор совпал");

  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-bar")).toHaveAttribute("data-verdict", "correct");
  await expect(viewer.getByTestId("verdict-screen")).toBeVisible();
  await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(viewer.locator(".scoreboard")).toContainText("100");
  await viewer.close();
});
