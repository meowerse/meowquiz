import { expect, openMenu, startGame, test, type Page } from "./fixtures";

const PHONES = [
  { width: 320, height: 640 },
  { width: 360, height: 740 },
  { width: 390, height: 844 },
];
const LANDSCAPE = { width: 844, height: 390 };
const LONG_TEAM = "Невероятно Длинное Название Команды Номер Один";

/** No horizontal overflow and no visible control under 44x44 on the current screen. */
async function expectTouchClean(page: Page): Promise<void> {
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    small: [...document.querySelectorAll<HTMLElement>("button, a, select, input, textarea")]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        // Visually hidden file inputs are 1x1 on purpose.
        return (
          element.getAttribute("type") !== "file" &&
          box.width > 0 &&
          !element.closest("[inert]") &&
          (box.width < 44 || box.height < 44)
        );
      })
      .map((element) => element.dataset.testid ?? element.textContent?.trim() ?? element.tagName),
  }));
  expect(result.overflow).toBeLessThanOrEqual(1);
  expect(result.small).toEqual([]);
}

for (const viewport of PHONES) {
  test(`phone ${viewport.width}x${viewport.height}: screens fit and controls are touchable`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openMenu(page);
    await expectTouchClean(page);

    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    await expectTouchClean(page);
    await page.getByRole("button", { name: "Меню" }).click();

    await startGame(page, {
      teams: [LONG_TEAM, "Бета"],
      tile: "tile-0-1",
    });
    await expectTouchClean(page);
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await expectTouchClean(page);
    await page.getByRole("button", { name: "Дальше" }).click();
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expectTouchClean(page);

    for (let theme = 0; theme < 5; theme += 1) {
      for (let question = 0; question < 5; question += 1) {
        if (theme === 0 && question === 1) continue;
        await page.getByTestId(`tile-${theme}-${question}`).click();
        await page.getByTestId("reveal-answer").click();
        await page.getByTestId("verdict-correct").click();
        await page.getByRole("button", { name: "Дальше" }).click();
      }
    }
    await expect(page.getByTestId("results")).toBeVisible();
    await expectTouchClean(page);
  });
}

test("landscape phone: board and verdict fit and stay touchable", async ({ page }) => {
  await page.setViewportSize(LANDSCAPE);
  await startGame(page, { teams: [LONG_TEAM, "Бета"], tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-screen")).toBeVisible();
  await expectTouchClean(page);
  await page.getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expectTouchClean(page);
  const tile = await page.getByTestId("tile-0-0").boundingBox();
  expect(tile?.height ?? 0).toBeGreaterThanOrEqual(44);
});
