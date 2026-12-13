import { expect, test } from "@playwright/test";
import { createQuiz, newProfile, openPanel, signIn, watchErrors } from "./helpers";

test("the library sign-in entry follows the build and preview preference", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("library-bar")).toBeVisible();
  await expect(page.getByTestId("library-signin")).toHaveCount(
    process.env["VITE_MQ_OPEN"] === "1" ? 1 : 0,
  );
  await page.goto("/?preview=1");
  await expect(page.getByTestId("library-signin")).toBeVisible();
});

// Shared modal behaviour in the library build: the panel, the sign-out dialog and the Devices sheet.
const scrim = { x: 8, y: 8 };

test("backdrop and Esc: idle dialogs close, a chosen import selection and the Devices sheet behave", async ({
  browser,
}) => {
  const { context, page } = await newProfile(browser);
  watchErrors(page, []);
  await page.goto("/?preview=1");
  await signIn(page, "alice");
  await createQuiz(page, "Для импорта", "вопрос");
  const panel = page.getByTestId("library-panel");

  await openPanel(page);
  await page.mouse.click(scrim.x, scrim.y);
  await expect(panel).toBeHidden();
  await expect(page.getByTestId("library-open")).toBeFocused();

  // A selection is unsaved input: neither the backdrop nor Esc may discard it.
  await openPanel(page);
  await panel.getByLabel("Для импорта").check();
  await page.mouse.click(scrim.x, scrim.y);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel("Для импорта")).toBeChecked();
  await panel.getByLabel("Для импорта").uncheck();
  await page.mouse.click(scrim.x, scrim.y);
  await expect(panel).toBeHidden();

  // Sign-out dialog (the shell closes the panel first): an idle one closes on the backdrop.
  await openPanel(page);
  await page.getByTestId("library-signout").click();
  const signout = page.getByTestId("signout-dialog");
  await expect(signout).toBeVisible();
  await expect(signout).toHaveAttribute("role", "alertdialog");
  await page.mouse.click(scrim.x, scrim.y);
  await expect(signout).toBeHidden();

  // Devices sheet (a Sheet).
  const opener = page.getByRole("button", { name: "Устройства" });
  await opener.click();
  const sheet = page.getByTestId("devices-sheet");
  await expect(sheet).toBeVisible();
  await page.mouse.click(scrim.x, scrim.y);
  await expect(sheet).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.click();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await context.close();
});
