import { expect, test } from "./fixtures";

test("a stage wallpaper is applied and mirrored to the projector", async ({ page, context }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  const settings = page.getByRole("dialog", { name: "Настройки" });
  await page.getByTestId("background-input").setInputFiles("fixtures/pixel.png");
  await expect(settings.getByText("Обычный фон без изображения")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--bg-image"),
      ),
    )
    .toContain("blob:");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect
    .poll(() =>
      viewer.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--bg-image"),
      ),
    )
    .toContain("blob:");
});

test("an imported image renders for the operator and the projector", async ({ page, context }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();

  const questionCard = page.locator(".editor-question").nth(1);
  await questionCard.getByRole("button", { name: "Добавить изображение" }).click();
  await page.getByTestId("question-image-input").setInputFiles("fixtures/pixel.png");
  await expect(page.getByText("Изображение добавлено", { exact: true })).toBeVisible();

  const text = await page.getByTestId("editor-question-1").inputValue();
  expect(text).toContain("[[img:");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();

  await page.getByRole("button", { name: "Меню" }).click();
  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();
  await page.getByTestId("tile-0-1").click();

  const image = page.locator('img[alt="Изображение к вопросу"]');
  await expect(image).toBeVisible();
  await expect(image).toHaveJSProperty("complete", true);
  await image.click();
  await expect(page.getByTestId("lightbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("lightbox")).toHaveCount(0);

  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.locator('img[alt="Изображение к вопросу"]')).toBeVisible();
});

test("an image is inserted at the caret with the chosen size", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();

  const card = page.locator(".editor-question").first();
  const textarea = page.getByTestId("editor-question-0");
  await textarea.fill("Кот сидит");
  await textarea.press("Home");
  await textarea.press("ArrowRight");
  await textarea.press("ArrowRight");
  await textarea.press("ArrowRight");

  await card.getByRole("button", { name: "L", exact: true }).click();
  await card.getByRole("button", { name: "Добавить изображение" }).click();
  await page.getByTestId("question-image-input").setInputFiles("fixtures/pixel.png");
  await expect(page.getByText("Изображение добавлено", { exact: true })).toBeVisible();

  await expect(textarea).toHaveValue(/^Кот \[\[img:.+\|l\]\] сидит$/);
  await expect(card.locator(".editor-preview img")).toBeVisible();
});

test("an option image is inserted at the caret too", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();

  const choiceCard = page
    .locator(".editor-question")
    .filter({ has: page.locator('input[type="radio"]') })
    .first();
  const option = choiceCard.getByPlaceholder("Вариант 1");
  await option.fill("Кот сидит");
  await option.press("Home");
  await option.press("ArrowRight");
  await option.press("ArrowRight");
  await option.press("ArrowRight");

  await choiceCard.getByRole("button", { name: "S", exact: true }).click();
  await choiceCard.getByRole("button", { name: "Картинка в вариант 1" }).click();
  await page.getByTestId("question-image-input").setInputFiles("fixtures/pixel.png");
  await expect(page.getByText("Изображение добавлено", { exact: true })).toBeVisible();

  await expect(option).toHaveValue(/^Кот \[\[img:.+\|s\]\] сидит$/);
});
