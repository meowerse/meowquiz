import { expect, startGame, test } from "./fixtures";

test("an operator reload resumes the question and the projector recovers", async ({
  page,
  context,
}) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");

  await page.reload();
  // The dead host's snapshot must not keep the old question on the projector.
  await expect(viewer.getByTestId("viewer-waiting")).toBeVisible({ timeout: 4000 });
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeVisible();
  await page.getByRole("button", { name: "Продолжить" }).click();

  await expect(page.getByRole("main")).toContainText("Константинополь");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);

  await page.getByTestId("reveal-answer").click();
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");
});
