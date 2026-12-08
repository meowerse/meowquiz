import AxeBuilder from "@axe-core/playwright";
import { expect, openMenu, settled, startGame, test, TOUCH_MIN } from "./fixtures";

const VIEWPORTS = [
  { width: 960, height: 540 },
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
];
const THEMES = ["dark", "light"] as const;

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    test(`menu is clean at ${viewport.width}x${viewport.height} (${theme})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openMenu(page);
      await page.evaluate((mode) => {
        localStorage.setItem("meowquiz:theme", mode);
        document.documentElement.dataset.theme = mode;
      }, theme);
      await settled(page);

      const noOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      );
      expect(noOverflow).toBe(true);

      const start = await page.getByTestId("start-game").boundingBox();
      expect(start?.height ?? 0).toBeGreaterThanOrEqual(TOUCH_MIN);

      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      expect(results.violations).toEqual([]);
    });
  }
}

test("board and question fit the minimum 960x540 viewport", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await startGame(page);
  await page.getByRole("button", { name: "К полю" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();

  const boardFits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(boardFits).toBe(true);
  const tile = await page.getByTestId("tile-0-0").boundingBox();
  expect(tile?.height ?? 0).toBeGreaterThanOrEqual(TOUCH_MIN);

  await page.getByTestId("tile-0-1").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  const questionFits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(questionFits).toBe(true);
});

for (const viewport of [
  { width: 960, height: 540 },
  { width: 1920, height: 1080 },
]) {
  test(`verdict fits ${viewport.width}x${viewport.height} without scrolling`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await startGame(page, { tile: "tile-0-1" });
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await settled(page);

    const fits = await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= window.innerWidth + 1 &&
        document.documentElement.scrollHeight <= window.innerHeight + 1,
    );
    expect(fits).toBe(true);
  });
}
