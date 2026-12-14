import { expect, test } from "@playwright/test";
import {
  cloudView,
  syncNow,
  createQuiz,
  newProfile,
  openPanel,
  signIn,
  watchErrors,
} from "./helpers";

test("the library sign-in entry follows the build and preview preference", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("quiz-select")).toBeVisible();
  await expect(page.getByTestId("library-open")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(
    await page.evaluate(() => innerHeight),
  );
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

test("one picker selects device and cloud quizzes without copying or mixing their edits", async ({
  page,
}) => {
  await signIn(page, "picker");
  await createQuiz(page, "На телефоне", "device question");
  await openPanel(page);
  await page.getByTestId("space-cloud").click();
  const picker = page.getByTestId("quiz-select");
  await expect(picker).toHaveAttribute("data-source", "cloud");
  await createQuiz(page, "В сети", "cloud question");
  await expect(picker.locator("optgroup")).toHaveCount(2);
  for (const [name, source, text] of [
    ["На телефоне", "device", "device question"],
    ["В сети", "cloud", "cloud question"],
  ] as const) {
    const option = picker.locator("option").filter({ hasText: name });
    await expect(option).toHaveCount(1);
    await picker.selectOption({ label: await option.innerText() });
    await expect(picker).toHaveAttribute("data-source", source);
    await expect(picker.locator("option:checked")).toContainText(name);
    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-question-1")).toHaveValue(text);
    await page.getByRole("button", { name: "Меню" }).click();
  }
});

test("first pull and remote deletion keep the selection in the active library", async ({
  page,
  browser,
}) => {
  const second = await newProfile(browser);
  await signIn(page, "picker-refresh");
  await cloudView(page);
  const picker = page.getByTestId("quiz-select");
  await expect(picker).toHaveValue("");
  await signIn(second.page, "picker-refresh");
  await cloudView(second.page);
  await createQuiz(second.page, "Из облака", "first");
  await syncNow(second.page);
  await syncNow(page);
  await expect(picker.locator("option:checked")).toContainText("Из облака");
  await expect(picker).not.toHaveValue("");
  await second.page.getByTestId("open-editor").click();
  await second.page.getByRole("button", { name: "Удалить набор" }).click();
  await second.page.getByRole("button", { name: "Подтвердить" }).click();
  await expect(second.page.getByText("Набор удалён", { exact: true })).toBeVisible();
  await second.page.getByRole("button", { name: "Меню" }).click();
  await syncNow(second.page);
  await syncNow(page);
  await expect(picker).toHaveValue("");
  await expect(picker).not.toContainText("Из облака");
  await second.context.close();
});
