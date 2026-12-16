import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { watchErrors } from "./helpers";

test.use({
  locale: "ru-RU",
  reducedMotion: "reduce",
  extraHTTPHeaders: { "Accept-Language": "ru-RU" },
});

test("public discover is a focused main landmark, axe clean and fits 320px", async ({ page }) => {
  const problems: string[] = [];
  watchErrors(page, problems);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/discover");
  const main = page.getByTestId("public-library");
  await expect(main).toBeVisible();
  await expect(page.locator("main.pub")).toBeFocused();
  await expect(main).toHaveRole("main");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.target).join(" ")}`),
  ).toEqual([]);
  expect(problems).toEqual([]);
});
