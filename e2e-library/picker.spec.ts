import { expect, test } from "@playwright/test";

test.use({
  locale: "ru-RU",
  extraHTTPHeaders: { "Accept-Language": "ru-RU" },
  viewport: { width: 682, height: 730 },
  reducedMotion: "reduce",
});

test("quiz and timer lists keep their anchors and support keyboard selection", async ({ page }) => {
  await page.goto("/?preview=1");
  await expect(page.getByTestId("library-signin")).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const picker = page.getByTestId("quiz-select");
  const start = page.getByTestId("start-game");
  const before = await start.boundingBox();
  await picker.click();
  await expect.poll(() => picker.evaluate((el) => el.matches(":open"))).toBe(true);
  expect(await picker.evaluate((el) => getComputedStyle(el, "::picker(select)").appearance)).toBe(
    "base-select",
  );
  expect(await start.boundingBox()).toEqual(before);
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();
  await expect(page.locator(".quiz-picker")).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(picker).toBeFocused();
  await expect(page.locator(".quiz-picker")).not.toHaveCSS("box-shadow", "none");
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.locator("#settings-tab-game").click();
  const timer = page.getByTestId("timer-seconds");
  const anchor = await timer.boundingBox();
  await timer.click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(timer).toHaveValue("30");
  expect(await timer.boundingBox()).toEqual(anchor);
});
