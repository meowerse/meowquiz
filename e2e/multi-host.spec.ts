import { expect, startGame, test } from "./fixtures";

test("a second operator tab cannot hijack the live projector", async ({ page, context }) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");

  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByTestId("start-game")).toBeEnabled();

  // The first host is still heartbeating, so the idle snapshot from the second
  // tab must be ignored rather than replacing the live question.
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  await expect(viewer.getByTestId("viewer-waiting")).toHaveCount(0);
});
