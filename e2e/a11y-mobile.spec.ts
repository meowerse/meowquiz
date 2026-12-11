import AxeBuilder from "@axe-core/playwright";
import { expect, openMenu, openSettings, settled, startGame, test, type Page } from "./fixtures";

const SIZES = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 844, height: 390 },
];
const LONG_TEAM = "Невероятно Длинное Название Команды Номер Один";

async function axeClean(page: Page, label: string): Promise<void> {
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(
    results.violations.map((v) => `${label}: ${v.id} ${v.nodes.map((n) => n.target).join(" ")}`),
  ).toEqual([]);
}

for (const size of SIZES) {
  test(`axe is clean on every main screen at ${size.width}x${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    await openMenu(page);
    await axeClean(page, "menu");

    for (const tab of ["general", "game", "look", "data"] as const) {
      await openSettings(page, tab);
      if (tab === "data") {
        await page.getByTestId("offline-recovery").locator("summary").click();
      }
      await axeClean(page, `settings ${tab}`);
    }
    await page.getByRole("button", { name: "Готово" }).click();

    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    await axeClean(page, "editor");
    await page.getByRole("button", { name: "Меню" }).click();

    await page.getByTestId("start-game").click();
    await page.getByTestId("team-name-0").fill(LONG_TEAM);
    await axeClean(page, "team setup");
    await page.getByTestId("start-quiz").click();
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await axeClean(page, "board");

    await page.getByTestId("tile-0-1").click();
    await axeClean(page, "question");
    await page.getByTestId("reveal-answer").click();
    await axeClean(page, "answer");
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await axeClean(page, "verdict");
    await page.getByRole("button", { name: "Дальше" }).click();

    await page.getByTestId("presenter-toggle").click();
    await axeClean(page, "board (presenter mode)");
    await page.getByTestId("presenter-toggle").click();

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
    await axeClean(page, "results");
  });
}

test("projector view is axe clean at phone width", async ({ page, context }) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.setViewportSize({ width: 390, height: 844 });
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  await axeClean(viewer, "viewer question");
});
