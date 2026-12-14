import { expect, openSettings, savedText, test } from "./fixtures";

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
        const listed = (await (await fetch("/sw.js")).text()).match(
          /const HASHES = (\{.*\});/,
        )?.[1];
        const [name] = (await caches.keys()).filter((key) => key.startsWith("meowquiz-"));
        if (!listed || !name) return false;
        const cached = await (await caches.open(name)).keys();
        return cached.length === Object.keys(JSON.parse(listed) as object).length;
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
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-root")).toBeVisible();
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();

  // The projector can show the question before the queued session write commits.
  await expect.poll(() => savedText(page)).toContain('"open":{');
  const question = await viewer.getByTestId("viewer-question-text").innerText();
  expect(question.trim()).not.toBe("");
  await page.reload();
  // Once the projector reconnects, the private host view replaces the single-screen stage.
  await expect(page.getByTestId("host-cockpit").getByRole("heading")).toHaveText(question);
  await expect(page.getByTestId("host-answer")).toBeVisible();
  await expect(viewer.getByTestId("viewer-question-text")).toHaveText(question);
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
  // App routes are served by the cached shell offline (deep link / reload).
  await page.goto("/library");
  await expect(page.getByTestId("editor-list")).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeVisible();

  // The storage notice shows one of its two calm lines.
  await openSettings(page, "data");
  await expect(page.getByTestId("persist-notice")).toContainText(
    /Данные защищены от очистки браузером|Браузер может очистить данные этого сайта/,
  );

  await context.setOffline(false);
  await page.reload();
  await expect(page.getByTestId("start-game")).toBeEnabled();
});

test("a new worker version waits, shows a menu notice and applies only on request", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  const swReady = () =>
    page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return registration.active?.state;
    });
  await expect.poll(swReady).toBe("activated");
  // Reload so this tab is controlled: only an update of a controlled page is offered.
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  await expect(page.getByTestId("update-notice")).toHaveCount(0);

  // The test server now serves the "next version" worker: same files, new cache name.
  await context.addCookies([{ name: "mq-next-sw", value: "1", url: page.url() }]);
  await page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).update();
  });
  await expect(page.getByTestId("update-notice")).toContainText("Доступна новая версия");
  // Waiting, not active: the running tab still has the old cache.
  const names = async (): Promise<string[]> => {
    // The page reloads once the update applies, so an evaluate can be cut off.
    const [result] = await Promise.allSettled([
      page.evaluate(async () => (await caches.keys()).toSorted()),
    ]);
    return result.status === "fulfilled" ? result.value : [];
  };
  await expect.poll(async () => (await names()).length).toBe(2);

  // Another MeowQuiz window is open (the projector): the update must refuse to swap under it.
  await page.evaluate(() => Object.assign(window, { mqMarker: 1 }));
  const projector = await context.newPage();
  await projector.goto("/viewer");
  await expect(projector.getByTestId("viewer-root")).toBeVisible();
  await page.getByTestId("update-apply").click();
  await expect(page.getByTestId("update-notice")).toContainText("Закройте остальные окна");
  expect(await names()).toHaveLength(2);
  expect(await page.evaluate(() => "mqMarker" in window)).toBe(true); // no reload happened

  await projector.close();
  await expect(async () => {
    if (await page.getByTestId("update-apply").count())
      await page.getByTestId("update-apply").click();
    expect((await names()).join()).toMatch(/^meowquiz-[0-9a-f]+next$/);
  }).toPass();
  await expect.poll(async () => (await names()).join()).toMatch(/^meowquiz-[0-9a-f]+next$/);
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await expect(page.getByTestId("update-notice")).toHaveCount(0);
});

test("the menu says when the app is available offline", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("offline-status")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("offline-status")).toHaveText("Доступно офлайн");
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.getByTestId("offline-recovery")).toContainText("quiz.alxnko.dev");
  await expect(page.getByTestId("offline-recovery")).toContainText(".mquiz");
});
