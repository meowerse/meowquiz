import { expect, startGame, test } from "./fixtures";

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
  const motion = page.getByRole("switch", { name: "Меньше движения" });
  await motion.click();
  await expect(motion).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.getByRole("switch", { name: "Меньше движения" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("auto colour swatches follow the resolved theme", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByRole("button", { name: "Светлая" }).click();
  await expect(page.getByTestId("background-color")).toHaveValue("#f7f3ec");
  await expect(page.getByTestId("focus-color")).toHaveValue("#14734f");
  await page.getByRole("button", { name: "Тёмная" }).click();
  await expect(page.getByTestId("background-color")).toHaveValue("#0b0c0f");
  await expect(page.getByTestId("focus-color")).toHaveValue("#7cf7c4");
});

test("resetting settings restores the defaults", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await page.getByRole("button", { name: "Светлая" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Сбросить настройки" }).click();
  const confirm = page.getByRole("dialog", { name: "Сбросить настройки?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Сбросить" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("button", { name: "Тёмная" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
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

test("settings fit the minimum viewport and hide native-only controls on web", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  const dialog = page.getByRole("dialog", { name: "Настройки" });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(961);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(541);
  const noOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );
  expect(noOverflow).toBe(true);
  await expect(page.getByTestId("monitor-select")).toHaveCount(0);
  await expect(page.getByText(/В браузере проектор открывается/)).toBeVisible();
});

test("the projector stays brand-free on every stage", async ({ page, context }) => {
  const idle = await context.newPage();
  await idle.goto("/viewer.html");
  await expect(idle.getByTestId("viewer-root")).toBeVisible();
  await expect(idle.getByText("Экран зрителей")).toHaveCount(0);
  await expect(idle.getByText("MeowQuiz")).toHaveCount(0);
  await expect(idle.getByText("Ожидание игры")).toBeVisible();
  await idle.close();

  await startGame(page, { tile: "tile-0-0" });
  await page.getByRole("button", { name: "К полю" }).click();
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  const quizTitle = (await page.locator(".toolbar-title").textContent()) ?? "";
  expect(quizTitle).not.toBe("");
  await expect(viewer.locator(".viewer-quiz")).toHaveText(quizTitle);

  await page.getByTestId("tile-0-0").click();
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  // A live question is pure stage: no brand, no quiz title, no role label.
  await expect(viewer.getByText("MeowQuiz")).toHaveCount(0);
  await expect(viewer.getByText("Экран зрителей")).toHaveCount(0);
  await expect(viewer.locator(".viewer-topbar")).toHaveCount(0);
  await expect(viewer.getByText(quizTitle)).toHaveCount(0);
});
