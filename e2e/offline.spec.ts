import { expect, test } from "./fixtures";

test("after one visit the app, projector, editor and saved data work offline", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();

  // Save a quiz while online, then wait for the worker to finish precaching the whole build.
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-title").fill("Мой тест");
  await page.getByTestId("editor-question-1").fill("Столица Франции?");
  await page.getByTestId("editor-answer-1").fill("Париж");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();

  await expect
    .poll(async () =>
      page.evaluate(async () => {
        await navigator.serviceWorker.ready;
        const listed = (await (await fetch("/sw.js")).text()).match(/const FILES = (\[.*\]);/)?.[1];
        const [name] = (await caches.keys()).filter((key) => key.startsWith("meowquiz-"));
        if (!listed || !name) return false;
        const cached = await (await caches.open(name)).keys();
        return cached.length === (JSON.parse(listed) as string[]).length;
      }),
    )
    .toBe(true);

  await context.setOffline(true);
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await expect(
    page.getByTestId("quiz-select").locator("option", { hasText: "Мой тест" }),
  ).toHaveCount(1);

  // The lazy editor chunk opens offline too.
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  await page.getByRole("button", { name: "Меню" }).click();

  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByTestId("tile-0-1").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();

  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-root")).toBeVisible();
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();

  // The saved session is still resumable.
  await page.reload();
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeVisible();

  // The storage notice shows one of its two calm lines.
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.getByTestId("persist-notice")).toContainText(
    /Данные защищены от очистки браузером|Браузер может очистить данные этого сайта/,
  );

  await context.setOffline(false);
  await page.reload();
  await expect(page.getByTestId("start-game")).toBeEnabled();
});
