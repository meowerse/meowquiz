import { expect, test } from "@playwright/test";
import { watchErrors } from "./helpers";

for (const locale of ["ru-RU", "en-US"]) {
  const ru = locale === "ru-RU";
  test.describe(locale, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });

    test("settings, editor actions and team controls fit narrow and wide windows", async ({
      page,
    }) => {
      const problems: string[] = [];
      watchErrors(page, problems);
      await page.goto("/?preview=1");
      await page.getByRole("button", { name: ru ? "Настройки" : "Settings", exact: true }).click();
      await page
        .getByTestId("theme-segmented")
        .getByRole("button", { name: ru ? "Тёмная" : "Light", exact: true })
        .click();
      await page.evaluate(() => document.fonts.ready.then(() => true));
      for (const [width, height] of [
        [320, 640],
        [960, 540],
      ] as const) {
        await page.setViewportSize({ width, height });
        const tabs = page.getByRole("tab");
        await expect(tabs).toHaveCount(4);
        for (const tab of await tabs.all()) {
          await tab.click();
          await expect(tab).toHaveAttribute("aria-selected", "true");
          expect(
            await page
              .locator("dialog[open]")
              .evaluate((el) =>
                [...el.querySelectorAll(".settings-pane,button,.settings-layout")]
                  .filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
                  .map((node) => node.className),
              ),
          ).toEqual([]);
        }
      }
      await page.keyboard.press("Escape");
      await page.getByTestId("open-editor").click();
      await expect(page.getByTestId("editor-title")).toBeVisible();
      for (const [width, height] of [
        [320, 640],
        [768, 1024],
        [981, 480],
        [1496, 840],
      ] as const) {
        await page.setViewportSize({ width, height });
        const actions = page.locator(".editor-sidebar-actions button");
        await expect(actions).toHaveCount(5);
        expect(
          await actions.evaluateAll((nodes) =>
            nodes
              .filter((el) => {
                const text = document.createRange();
                const leaf =
                  Array.from(el.childNodes).find((n) => n.nodeType === Node.TEXT_NODE) ??
                  el.querySelector("span") ??
                  el;
                text.selectNodeContents(leaf);
                const lines = new Set(
                  Array.from(text.getClientRects())
                    .filter((r) => r.width > 0 && r.height > 0)
                    .map((r) => Math.round(r.y)),
                );
                const box = el.getBoundingClientRect();
                return (
                  el.scrollWidth > el.clientWidth + 1 ||
                  box.height < 44 ||
                  box.left < 0 ||
                  box.right > innerWidth ||
                  lines.size > 1
                );
              })
              .map((el) => el.innerText),
          ),
        ).toEqual([]);
      }
      await page.goBack();
      await page.getByTestId("start-game").click();
      const counter = page.locator(".team-form .stepper");
      await expect(counter).toBeVisible();
      for (const width of [320, 816, 1440]) {
        await page.setViewportSize({ width, height: 640 });
        expect(await counter.evaluate((el) => el.clientWidth)).toBeLessThan(180);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      }
      await counter.getByRole("button").last().click();
      await expect(page.getByTestId("team-name-2")).toBeVisible();
      await page.getByTestId("start-quiz").click();
      await expect(page.getByTestId("tile-0-0")).toBeEnabled();
      await page.setViewportSize({ width: 320, height: 640 });
      const headings = page.locator(".board-header");
      await expect(headings).toHaveCount(5);
      expect(
        await headings.evaluateAll((nodes) =>
          nodes
            .filter(
              (el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
            )
            .map((el) => el.textContent),
        ),
      ).toEqual([]);
      expect(problems).toEqual([]);
    });

    test("the counter and launch actions fit at maximum interface scale", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto("/?preview=1");
      await page.getByRole("button", { name: ru ? "Настройки" : "Settings", exact: true }).click();
      await page.getByTestId("ui-scale").press("End");
      await expect(page.getByTestId("ui-scale")).toHaveValue("1.4");
      await page.setViewportSize({ width: 568, height: 320 });
      await page.locator("#settings-tab-game").click();
      await expect(page.getByTestId("timer-seconds")).toBeVisible();
      await page.getByTestId("timer-seconds").click({ trial: true });
      expect(
        await page.locator(".settings-pane:visible").evaluate((el) => el.clientHeight),
      ).toBeGreaterThan(88);
      await page.setViewportSize({ width: 320, height: 640 });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.evaluate(() => document.fonts.ready.then(() => true));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        320,
      );
      for (const control of await page.locator(".stepper button, .launch-actions button").all()) {
        await expect(control).toBeVisible();
        expect(
          await control.evaluate(
            (el) =>
              el.scrollWidth <= el.clientWidth + 1 &&
              el.getBoundingClientRect().right <= innerWidth,
          ),
        ).toBe(true);
      }
    });

    test("another language's demo opens separately without replacing the saved set", async ({
      page,
    }) => {
      await page.goto("/?preview=1");
      const original = ru ? "Демо-набор" : "Demo quiz";
      await expect(page.getByTestId("quiz-select").locator("option:checked")).toHaveText(original);
      await page.getByRole("button", { name: ru ? "Настройки" : "Settings", exact: true }).click();
      await page
        .getByTestId("language-segmented")
        .getByRole("button", { name: ru ? "English" : "Русский", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await page.getByTestId("open-editor").click();
      await expect(page.getByTestId("editor-title")).toHaveValue(original);
      await page.getByTestId("editor-load-demo").click();
      await expect(page.getByTestId("editor-title")).toHaveValue(ru ? "Demo quiz" : "Демо-набор");
      const saved = page.getByTestId("editor-list").getByRole("button");
      await expect(saved).toHaveCount(1);
      await expect(saved).toContainText(original);
      await page.getByTestId("editor-save").click();
      await expect(saved).toHaveCount(2);
      await expect(page.getByTestId("editor-load-demo")).toBeEnabled();
      await saved.filter({ hasText: original }).click();
      await expect(page.getByTestId("editor-title")).toHaveValue(original);
    });
  });
}
