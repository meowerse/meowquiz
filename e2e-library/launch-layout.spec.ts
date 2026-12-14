import { expect, test } from "@playwright/test";
import { watchErrors } from "./helpers";

const sizes = [
  [320, 640],
  [390, 844],
  [768, 1024],
  [960, 540],
  [1366, 768],
] as const;

for (const locale of ["en-US", "ru-RU"]) {
  test.describe(`signed-out launch in ${locale}`, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });

    test("fits phones, tablets and laptops with keyboard access to sign-in", async ({ page }) => {
      const problems: string[] = [];
      watchErrors(page, problems);
      await page.goto("/?preview=1");
      const picker = page.getByTestId("quiz-select");
      const signIn = page.getByTestId("library-signin");
      await expect(picker).toHaveAccessibleName(locale === "ru-RU" ? "Набор" : "Quiz");
      await expect(signIn).toHaveAccessibleName(
        locale === "ru-RU" ? "Войти через Meowerse" : "Sign in with Meowerse",
      );
      await expect(page.getByTestId("library-open")).toHaveCount(0);
      await expect(page.getByTestId("start-game")).toBeEnabled();
      await page.evaluate(() => document.fonts.ready.then(() => true));

      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        for (const theme of ["dark", "light"]) {
          await test.step(`${width}×${height} ${theme}`, async () => {
            const issues = await page.evaluate((mode) => {
              const root = document.documentElement;
              root.dataset.theme = mode;
              const failures: string[] = [];
              if (root.scrollWidth > innerWidth || root.scrollHeight > innerHeight)
                failures.push("page overflow");

              const rows = [
                ".toolbar",
                ".quiz-picker",
                ".launch-row",
                ".launch-actions",
                ".library-bar",
              ];
              for (const [index, selector] of rows.entries()) {
                const previous = rows[index - 1];
                const row = document.querySelector(selector);
                if (!row) throw new Error(selector);
                const before = previous && document.querySelector(previous);
                if (
                  before &&
                  before.getBoundingClientRect().bottom > row.getBoundingClientRect().top
                )
                  failures.push(`${previous} overlaps or follows ${selector}`);
              }
              const controls = Array.from(
                document.querySelectorAll<HTMLElement>(
                  ".app-menu :is(button, select, a[data-testid])",
                ),
              ).filter((el) => el.getClientRects().length);
              for (const [index, control] of controls.entries()) {
                const a = control.getBoundingClientRect();
                const name = control.dataset.testid ?? control.getAttribute("aria-label");
                if (
                  a.width < 44 ||
                  a.height < 44 ||
                  a.left < 0 ||
                  a.right > innerWidth ||
                  a.top < 0 ||
                  a.bottom > innerHeight
                )
                  failures.push(`Small or clipped target: ${name}`);
                for (const other of controls.slice(index + 1)) {
                  const b = other.getBoundingClientRect();
                  if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
                    failures.push(`Overlapping target: ${name}`);
                }
              }
              return failures;
            }, theme);
            expect(issues).toEqual([]);
          });
        }
      }

      await picker.focus();
      await expect(picker).toBeFocused();
      for (const next of [
        page.locator(".stepper button:enabled").first(),
        page.getByTestId("start-game"),
        page.getByTestId("open-editor"),
        signIn,
      ]) {
        await page.keyboard.press("Tab");
        await expect(next).toBeFocused();
      }
      await page.setViewportSize({ width: 320, height: 640 });
      await page
        .getByRole("button", { name: locale === "ru-RU" ? "Настройки" : "Settings", exact: true })
        .click();
      const languages = page.getByTestId("language-segmented");
      await expect(languages).toBeVisible();
      expect(
        await languages
          .locator("button")
          .evaluateAll((buttons) => buttons.every((b) => b.scrollWidth <= b.clientWidth)),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect(languages).toBeHidden();
      await page.getByTestId("open-editor").click();
      await expect(page.locator(".editor-main")).toBeVisible();
      for (const button of await page.locator(".editor-sidebar-actions button").all()) {
        await button.click({ trial: true });
      }
      expect(
        await page.locator(".editor-screen").evaluate((screen) => screen.scrollWidth <= innerWidth),
      ).toBe(true);
      await page.setViewportSize({ width: 1280, height: 360 });
      await page.locator(".quiz-list-item").first().click({ trial: true });
      for (const button of await page.locator(".editor-sidebar-actions button").all()) {
        await button.click({ trial: true });
      }
      expect(problems).toEqual([]);
    });
  });
}
