import AxeBuilder from "@axe-core/playwright";
import { expect, openSettings, startGame, test } from "./fixtures";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function setRange(
  page: import("@playwright/test").Page,
  testId: string,
  value: string,
): Promise<void> {
  await page.getByTestId(testId).evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, next);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function dropPng(page: import("@playwright/test").Page, selector: string): Promise<void> {
  await page.evaluate(
    async ({ base64, target }) => {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1)
        bytes[index] = binary.charCodeAt(index);
      const file = new File([bytes], "drop.png", { type: "image/png" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const element = document.querySelector(target);
      if (!element) throw new Error(`нет элемента ${target}`);
      for (const type of ["dragenter", "dragover", "drop"]) {
        element.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }),
        );
      }
    },
    { base64: PNG_BASE64, target: selector },
  );
}

test("panel opacity, UI scale and projector scale persist and mirror", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await openSettings(page, "look");
  await setRange(page, "panel-opacity", "0.7");
  await openSettings(page, "general");
  await setRange(page, "ui-scale", "1.4");
  await openSettings(page, "game");
  await setRange(page, "presenter-scale", "1.5");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--panel-opacity").trim(),
      ),
    )
    .toBe("0.7");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--ui-scale").trim(),
      ),
    )
    .toBe("1.4");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.setViewportSize({ width: 960, height: 540 });
  const scaledFits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(scaledFits).toBe(true);
  await openSettings(page);
  const footer = await page.locator(".settings-panel").boundingBox();
  expect((footer?.y ?? 0) + (footer?.height ?? 0)).toBeLessThanOrEqual(541);
  await page.getByRole("button", { name: "Готово" }).click();
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.reload();
  await openSettings(page, "look");
  await expect(page.getByTestId("panel-opacity")).toHaveValue("0.7");
  await openSettings(page, "general");
  await expect(page.getByTestId("ui-scale")).toHaveValue("1.4");
  await openSettings(page, "game");
  await expect(page.getByTestId("presenter-scale")).toHaveValue("1.5");
  await page.getByRole("button", { name: "Готово" }).click();

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect
    .poll(() =>
      viewer.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--presenter-scale").trim(),
      ),
    )
    .toBe("1.5");
  await expect
    .poll(() =>
      viewer.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--panel-opacity").trim(),
      ),
    )
    .toBe("0.7");
});

test("the question timer runs on the host and the projector", async ({ page }) => {
  await page.goto("/");
  await openSettings(page, "game");
  await page.getByTestId("timer-seconds").selectOption("30");
  await page.getByRole("button", { name: "Готово" }).click();

  await startGame(page, { tile: "tile-0-1" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(page.getByTestId("host-cockpit")).toBeVisible();

  await page.getByTestId("timer-start").click();
  await expect(page.getByTestId("operator-timer")).toContainText(/0:(29|30)/);
  await expect(viewer.getByTestId("viewer-timer")).toContainText(/0:(29|30)/);
  const timerFont = await viewer.evaluate(() =>
    Number.parseFloat(
      getComputedStyle(document.querySelector(".viewer-timer") as Element).fontSize,
    ),
  );
  expect(timerFont).toBeGreaterThanOrEqual(30);

  await page.getByRole("button", { name: "Пауза таймера" }).click();
  await expect(page.getByRole("button", { name: "Продолжить таймер" })).toBeVisible();
  await page.getByRole("button", { name: "Сбросить таймер" }).click();
  await expect(page.getByTestId("operator-timer")).toContainText("0:30");
});

test("presenter notes stay on the host screen", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  const notes = page.getByTestId("editor-notes-0-0");
  await expect(notes).toBeVisible();
  await notes.fill("Не говорить вслух");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await page.getByRole("button", { name: "Меню" }).click();

  await startGame(page, { tile: "tile-0-0" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await expect(page.getByTestId("host-notes")).toContainText("Не говорить вслух");
  await expect(viewer.getByText("Не говорить вслух")).toHaveCount(0);
});

test("projector board and question stay readable at 1280x720", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await startGame(page, { tile: "tile-0-0" });
  await page.getByRole("button", { name: "К полю" }).click();
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await viewer.setViewportSize({ width: 1280, height: 720 });
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  const board = await viewer.evaluate(() => {
    const tile = (document.querySelector(".viewer .board-tile") as Element).getBoundingClientRect();
    return {
      theme: Number.parseFloat(
        getComputedStyle(document.querySelector(".viewer .board-header") as Element).fontSize,
      ),
      value: Number.parseFloat(
        getComputedStyle(document.querySelector(".viewer .board-value") as Element).fontSize,
      ),
      score: Number.parseFloat(
        getComputedStyle(document.querySelector(".viewer .scoreboard-score") as Element).fontSize,
      ),
      tile: tile.height,
      fits: document.documentElement.scrollWidth <= window.innerWidth + 1,
    };
  });
  expect(board.theme).toBeGreaterThanOrEqual(24);
  expect(board.value).toBeGreaterThanOrEqual(38);
  expect(board.score).toBeGreaterThanOrEqual(26);
  expect(board.tile).toBeGreaterThanOrEqual(60);
  expect(board.fits).toBe(true);

  await page.getByTestId("tile-0-0").click();
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  const question = await viewer.evaluate(() => {
    return {
      text: Number.parseFloat(
        getComputedStyle(document.querySelector(".viewer .question-text") as Element).fontSize,
      ),
      option: Number.parseFloat(
        getComputedStyle(document.querySelector(".viewer .option-card") as Element).fontSize,
      ),
    };
  });
  expect(question.text).toBeGreaterThanOrEqual(46);
  expect(question.option).toBeGreaterThanOrEqual(30);
});

test("a 55% wallpaper stays axe-clean and 200% projector type fits", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await openSettings(page, "game");
  await setRange(page, "presenter-scale", "2");
  await openSettings(page, "look");
  await setRange(page, "panel-opacity", "0.55");
  await dropPng(page, '[data-testid="background-preview"]');
  await expect(page.locator('[data-testid="background-preview"] img')).toBeVisible();
  await page.getByRole("button", { name: "Готово" }).click();

  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);

  await startGame(page, { tile: "tile-0-0" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  const fits = await viewer.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(fits).toBe(true);
  const font = await viewer.evaluate(() =>
    Number.parseFloat(
      getComputedStyle(document.querySelector(".viewer .question-text") ?? document.body).fontSize,
    ),
  );
  expect(font).toBeGreaterThan(90);
});

test("an image can be dropped on the wallpaper preview and into a question field", async ({
  page,
}) => {
  await page.goto("/");
  await openSettings(page, "look");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.getByTestId("open-editor").click();
  const prompt = page.getByTestId("editor-question-0");
  await prompt.click();
  await dropPng(page, ".editor-screen");
  await expect(prompt).toHaveValue(/\[\[img:.+\.webp\|m\]\]/);
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();

  await page.getByRole("button", { name: "Меню" }).click();
  await openSettings(page, "data");
  await page.getByRole("dialog", { name: "Настройки" }).getByText("Подробнее").click();
  await expect(page.getByTestId("storage-stats")).toBeVisible();
  await expect(page.getByTestId("storage-stats")).toContainText("Наборы");
  await openSettings(page, "look");
  await dropPng(page, '[data-testid="background-preview"]');
  await expect(page.locator('[data-testid="background-preview"] img')).toBeVisible();
});
