import { test as base, expect, type Page } from "@playwright/test";

/** Waits for finite CSS animations so axe never scans a half-faded frame. */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(finite.map((animation) => animation.finished));
  });
}

/**
 * Every E2E test fails on uncaught errors, console errors (including CSP
 * violations) and any request that leaves localhost. MeowQuiz is offline-only.
 */
export const test = base.extend<{ offlineGuard: void }>({
  offlineGuard: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") problems.push(`console: ${message.text()}`);
      });
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.protocol === "blob:" || url.protocol === "data:") return;
        const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
        if (!local) problems.push(`remote request: ${request.url()}`);
      });
      await use();
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export async function openMenu(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
}

export async function startGame(
  page: Page,
  options: { teams?: string[]; tile?: string } = {},
): Promise<void> {
  await openMenu(page);
  await page.getByTestId("start-game").click();
  const names = options.teams ?? ["Альфа", "Бета"];
  for (const [index, name] of names.entries()) {
    await page.getByTestId(`team-name-${index}`).fill(name);
  }
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByTestId(options.tile ?? "tile-0-1").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
}

/**
 * 44px touch target with a 0.5px tolerance: Firefox lays out 44px boxes as 43.99997px
 * (sub-pixel rounding of rem/scale math). A real shortfall is always whole pixels.
 */
export const TOUCH_MIN = 43.5;

/** No horizontal overflow and no visible control under 44x44 on the current screen. */
export async function expectTouchClean(page: Page): Promise<void> {
  const result = await page.evaluate(
    (min) => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      small: [...document.querySelectorAll<HTMLElement>("button, a, select, input, textarea")]
        .filter((element) => {
          const box = element.getBoundingClientRect();
          // Visually hidden file inputs are 1x1 on purpose.
          return (
            element.getAttribute("type") !== "file" &&
            box.width > 0 &&
            !element.closest("[inert]") &&
            (box.width < min || box.height < min)
          );
        })
        .map((element) => element.dataset.testid ?? element.textContent?.trim() ?? element.tagName),
    }),
    TOUCH_MIN,
  );
  expect(result.overflow).toBeLessThanOrEqual(1);
  expect(result.small).toEqual([]);
}
