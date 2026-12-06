import { expect, openMenu, test } from "./fixtures";

test("menu renders with the seeded demo set and no remote requests", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");
  expect(response?.headers()["x-content-type-options"]).toBe("nosniff");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await expect(page.getByRole("heading", { name: "Новая игра" })).toBeVisible();
  await expect(page.getByText("MeowQuiz", { exact: true })).toBeVisible();
  await expect(page.getByTestId("quiz-select")).toHaveValue("Демо-набор");
});

test("the primary action is at least 44px tall", async ({ page }) => {
  await openMenu(page);
  const box = await page.getByTestId("start-game").boundingBox();
  expect(box).not.toBeNull();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
});

test("the viewer route shows the waiting screen", async ({ page }) => {
  await page.goto("/viewer.html");
  await expect(page.getByTestId("viewer-root")).toBeVisible();
  await expect(page.getByTestId("viewer-waiting")).toBeVisible();
});
