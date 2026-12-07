import { expect, startGame, test } from "./fixtures";

test("a full game reaches shared results and can restart", async ({ page, context }) => {
  await startGame(page, { teams: ["Альфа", "Бета"] });
  await page.getByRole("button", { name: "К полю" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();

  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();

  for (let theme = 0; theme < 5; theme += 1) {
    for (let question = 0; question < 5; question += 1) {
      await page.getByTestId(`tile-${theme}-${question}`).click();
      await expect(page.getByTestId("host-cockpit")).toBeVisible();
      await page.getByTestId("reveal-answer").click();
      await page.getByTestId("verdict-correct").click();
      await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
      if (theme === 4 && question === 4) break;
      await expect(page.getByTestId("board-grid")).toBeVisible();
    }
  }

  await expect(page.getByTestId("results")).toBeVisible();
  await expect(viewer.getByTestId("viewer-results")).toBeVisible();
  await expect(viewer.getByTestId("viewer-results")).toContainText("3900");
  await expect(viewer.getByTestId("viewer-results")).toContainText("Альфа");

  // Opened after the game ended: the projector still recovers the results.
  const late = await context.newPage();
  await late.goto("/viewer.html");
  await expect(late.getByTestId("viewer-results")).toContainText("3900");

  await page.getByTestId("play-again").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
});
