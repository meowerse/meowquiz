import { expect, startGame, test } from "./fixtures";

test("with a projector connected the operator becomes a private-answer cockpit", async ({
  page,
}) => {
  await startGame(page, { tile: "tile-0-1" });
  await expect(page.getByTestId("question-stage")).toBeVisible();

  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();

  // Host sees the answer immediately; the room must not.
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await expect(page.getByTestId("host-answer")).toContainText("1453");
  await page.setViewportSize({ width: 960, height: 540 });
  const cockpitFits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(cockpitFits).toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByTestId("host-answer-state")).toHaveText("Не видно зрителям");
  await expect(page.getByTestId("viewer-status")).toContainText("Проектор подключён");
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(viewer.getByText("1453")).toHaveCount(0);

  await page.getByTestId("reveal-answer").click();
  await expect(page.getByTestId("host-answer-state")).toHaveText("Открыто зрителям");
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");

  await page.getByTestId("verdict-correct").click();
  // The operator gets a docked bar; the projector gets the whole screen.
  await expect(page.getByTestId("verdict-bar")).toBeVisible();
  await expect(page.getByTestId("verdict-screen")).toHaveCount(0);
  const stage = viewer.getByTestId("verdict-screen");
  await expect(stage).toBeVisible();
  const viewport = viewer.viewportSize();
  const box = await stage.boundingBox();
  expect(viewport).not.toBeNull();
  expect(box?.width ?? 0).toBeGreaterThanOrEqual((viewport?.width ?? 1) - 1);
  expect(box?.height ?? 0).toBeGreaterThanOrEqual((viewport?.height ?? 1) - 1);

  await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.getByTestId("host-rail")).toBeVisible();
});

test("the host rail changes the turn and adjusts a score without a dialog", async ({ page }) => {
  await startGame(page, { tile: "tile-0-0" });
  await page.getByRole("button", { name: "К полю" }).click();
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();

  const rail = page.getByTestId("host-rail");
  await expect(rail).toBeVisible();
  const beta = rail.getByRole("button", { name: "Передать ход: Бета" });
  await beta.click();
  await expect(beta).toHaveAttribute("aria-pressed", "true");

  await rail.getByRole("button", { name: "Добавить 100: Бета" }).click();
  await expect(rail.getByRole("button", { name: "Передать ход: Бета" })).toContainText("100");
});

test("clicking the board while a verdict is docked moves the projector on", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(page.getByTestId("host-cockpit")).toBeVisible();

  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-bar")).toBeVisible();
  await expect(viewer.getByTestId("verdict-screen")).toBeVisible();

  // Skip «Дальше»: opening the next board tile must clear the stale verdict.
  await page.getByTestId("tile-0-0").click();
  await expect(page.getByTestId("verdict-bar")).toHaveCount(0);
  await expect(viewer.getByTestId("viewer-question")).toContainText("Гагарин");
  await expect(viewer.getByTestId("verdict-screen")).toHaveCount(0);
});

test("closing the projector returns the operator to the single-screen stage", async ({
  page,
  context,
}) => {
  await startGame(page, { tile: "tile-0-1" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(page.getByTestId("host-cockpit")).toBeVisible();

  await viewer.close();
  await expect(page.getByTestId("question-stage")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("host-cockpit")).toHaveCount(0);
  const extra = await context.pages();
  expect(extra.length).toBe(1);
});
