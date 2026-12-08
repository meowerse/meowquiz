import { expect, openMenu, startGame, test } from "./fixtures";

const SECRET = "1453"; // answer of the demo quiz tile-0-1

const bodyHas = (page: import("@playwright/test").Page, text: string): Promise<boolean> =>
  page.evaluate((needle) => document.documentElement.innerHTML.includes(needle), text);

test("presenter mode hides host chrome, is keyboard reachable, remembered, and keeps recovery", async ({
  page,
}) => {
  await startGame(page);
  await page.getByRole("button", { name: "К полю" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.getByRole("button", { name: "Настройки" })).toBeVisible();

  // Keyboard: focus the switch and press Enter; focus must survive the re-render.
  const toggle = page.getByTestId("presenter-toggle");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toBeFocused();
  await expect(page.getByRole("button", { name: "Настройки" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Меню" })).toHaveCount(0);
  // Audience-visible content stays: board, turn and scores.
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.locator(".turn-chip")).toBeVisible();

  // Remembered per device: survives a reload (the saved game resumes from the menu).
  await page.reload();
  await page.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByTestId("presenter-toggle")).toHaveAttribute("aria-pressed", "true");

  // Recovery: the switch brings everything back.
  await page.getByTestId("presenter-toggle").click();
  await expect(page.getByRole("button", { name: "Настройки" })).toBeVisible();
  await expect(page.getByTestId("presenter-toggle")).toHaveAttribute("aria-pressed", "false");
});

test("presenter mode never exposes the answer before reveal; a projector restores the cockpit", async ({
  page,
  context,
}) => {
  await startGame(page);
  await page.getByRole("button", { name: "К полю" }).click();
  await page.getByTestId("presenter-toggle").click();
  await page.getByTestId("tile-0-1").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();

  // Before reveal: no answer text anywhere in the DOM, host toolbar gone, timer/reveal reachable.
  expect(await bodyHas(page, SECRET)).toBe(false);
  await expect(page.getByRole("button", { name: "К полю" })).toHaveCount(0);
  await expect(page.getByTestId("reveal-answer")).toBeVisible();

  await page.getByTestId("reveal-answer").click();
  await expect(page.getByTestId("answer-panel")).toContainText(SECRET);
  await expect(page.getByTestId("host-notes")).toHaveCount(0);

  // A second window opens: the host needs the private cockpit, so presenter mode steps aside.
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await expect(page.getByTestId("presenter-toggle")).toHaveCount(0);
  await viewer.close();
});

test("the projector never gets the answer while a presenter-mode host has a question open", async ({
  page,
  context,
}) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  expect(await bodyHas(viewer, SECRET)).toBe(false);
  await viewer.close();
});

test("the menu has no presenter switch", async ({ page }) => {
  await openMenu(page);
  await expect(page.getByTestId("presenter-toggle")).toHaveCount(0);
});
