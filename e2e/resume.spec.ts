import { expect, startGame, test } from "./fixtures";

test("an operator reload resumes the question and the projector recovers", async ({
  page,
  context,
}) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");

  await page.getByTestId("reveal-answer").click();
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");

  await page.reload();
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeVisible();
  await page.getByRole("button", { name: "Продолжить" }).click();

  await expect(page.getByTestId("question-stage")).toContainText("Константинополь");
  await expect(page.getByTestId("answer-panel")).toContainText("1453");
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");
});
