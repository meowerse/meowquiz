import { expect, test } from "./fixtures";

async function setColor(
  page: import("@playwright/test").Page,
  testId: string,
  value: string,
): Promise<void> {
  const input = page.getByTestId(testId);
  await input.evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, next);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

test("motion preference persists and applies to the document", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByLabel("Меньше движения").check();
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.getByLabel("Меньше движения")).toBeChecked();
});

test("auto colour swatches follow the resolved theme", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByLabel("Светлая").check();
  await expect(page.getByTestId("background-color")).toHaveValue("#f7f3ec");
  await expect(page.getByTestId("focus-color")).toHaveValue("#14734f");
  await page.getByLabel("Тёмная").check();
  await expect(page.getByTestId("background-color")).toHaveValue("#0b0c0f");
  await expect(page.getByTestId("focus-color")).toHaveValue("#7cf7c4");
});

test("resetting settings restores the defaults", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByLabel("Светлая").check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Сбросить" }).click();
  const confirm = page.getByRole("dialog", { name: "Сбросить настройки?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Сбросить" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByLabel("Тёмная")).toBeChecked();
  await expect(page.getByTestId("background-color")).toHaveValue("#0b0c0f");
});

test("custom colours apply with guardrails, persist and mirror to the projector", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await setColor(page, "background-color", "#101820");
  await setColor(page, "accent-color", "#ff0000");
  await setColor(page, "focus-color", "#00ff00");

  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
      ),
    )
    .toBe("#ff0000");
  const vars = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const read = (name: string): string => style.getPropertyValue(name).trim();
    return {
      bg: read("--bg"),
      text: read("--text"),
      ink: read("--accent-ink"),
      focus: read("--focus"),
    };
  });
  expect(vars.bg).toBe("#101820");
  expect(vars.text).not.toBe("");
  expect(vars.ink).not.toBe("");
  expect(vars.focus).not.toBe("");

  await page.getByRole("button", { name: "Готово" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.getByTestId("accent-color")).toHaveValue("#ff0000");
  await expect(page.getByTestId("background-color")).toHaveValue("#101820");
  await page.getByRole("button", { name: "Готово" }).click();

  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect
    .poll(() =>
      viewer.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
      ),
    )
    .toBe("#ff0000");
  await expect
    .poll(() =>
      viewer.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
      ),
    )
    .toBe("#101820");
});

test("the projector copy does not keep a visible role label", async ({ page }) => {
  await page.goto("/viewer.html");
  await expect(page.getByTestId("viewer-root")).toBeVisible();
  await expect(page.getByText("Экран зрителей")).toHaveCount(0);
  await expect(page.getByText("MeowQuiz")).toHaveCount(0);
});
