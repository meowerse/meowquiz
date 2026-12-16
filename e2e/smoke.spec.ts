import { expect, openMenu, startGame, test, TOUCH_MIN } from "./fixtures";

test("menu renders with the seeded demo set and no remote requests", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");
  expect(response?.headers()["x-content-type-options"]).toBe("nosniff");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await expect(page.getByRole("heading", { level: 1, name: "MeowQuiz" })).toBeVisible();
  // The menu is the one screen besides the splash that carries the brand lockup.
  await expect(page.getByText("MeowQuiz")).toHaveCount(1);
  await expect(page.getByTestId("quiz-select").locator("option:checked")).toHaveText("Демо-набор");
});

test("the primary action is at least 44px tall", async ({ page }) => {
  await openMenu(page);
  const box = await page.getByTestId("start-game").boundingBox();
  expect(box).not.toBeNull();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(TOUCH_MIN);
});

test("the viewer route shows the waiting screen", async ({ page }) => {
  await page.goto("/viewer");
  await expect(page.getByTestId("viewer-root")).toBeVisible();
  await expect(page.getByTestId("viewer-waiting")).toBeVisible();
});

test("release flow: play one question, then reload offline and resume", async ({
  page,
  context,
}) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await page.getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("tile-0-1")).toBeDisabled();

  // The worker must hold the whole build before the network goes away.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await navigator.serviceWorker.ready;
        const listed = (await (await fetch("/sw.js")).text()).match(
          /const HASHES = (\{.*\});/,
        )?.[1];
        const [name] = (await caches.keys()).filter((key) => key.startsWith("meowquiz-"));
        if (!listed || !name) return false;
        return (
          (await (await caches.open(name)).keys()).length === Object.keys(JSON.parse(listed)).length
        );
      }),
    )
    .toBe(true);

  await context.setOffline(true);
  await page.goto("/");
  await expect(page.getByTestId("offline-status")).toHaveText("Доступно офлайн");
  await page.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByTestId("tile-0-1")).toBeDisabled();
  await expect(page.locator(".scoreboard-score").first()).toHaveText("200");
  await context.setOffline(false);
});
