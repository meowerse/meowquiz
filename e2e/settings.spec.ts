import AxeBuilder from "@axe-core/playwright";
import { expect, openSettings, startGame, test } from "./fixtures";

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
  await openSettings(page, "general");
  const motion = page.getByRole("switch", { name: "Меньше движения" });
  await motion.click();
  await expect(motion).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  await openSettings(page, "general");
  await expect(page.getByRole("switch", { name: "Меньше движения" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("auto colour swatches follow the resolved theme", async ({ page }) => {
  await page.goto("/");
  await openSettings(page, "general");
  await page.getByRole("button", { name: "Светлая" }).click();
  await openSettings(page, "look");
  await expect(page.getByTestId("background-color")).toHaveValue("#f7f3ec");
  await expect(page.getByTestId("focus-color")).toHaveValue("#14734f");
  await openSettings(page, "general");
  await page.getByRole("button", { name: "Тёмная" }).click();
  await openSettings(page, "look");
  await expect(page.getByTestId("background-color")).toHaveValue("#0b0c0f");
  await expect(page.getByTestId("focus-color")).toHaveValue("#7cf7c4");
});

test("resetting settings restores the defaults", async ({ page }) => {
  await page.goto("/");
  await openSettings(page, "general");
  await page.getByRole("button", { name: "Светлая" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await openSettings(page, "data");
  await page.getByRole("button", { name: "Сбросить настройки" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Сбросить настройки?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Сбросить" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await openSettings(page, "general");
  await expect(page.getByRole("button", { name: "Тёмная" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await openSettings(page, "look");
  await expect(page.getByTestId("background-color")).toHaveValue("#0b0c0f");
});

test("custom colours apply with guardrails, persist and mirror to the projector", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await openSettings(page, "look");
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
  await openSettings(page, "look");
  await expect(page.getByTestId("accent-color")).toHaveValue("#ff0000");
  await expect(page.getByTestId("background-color")).toHaveValue("#101820");
  await page.getByRole("button", { name: "Готово" }).click();

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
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
  await openSettings(page, "game");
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
  await idle.goto("/viewer");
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

const TAB_IDS = ["general", "game", "look", "data"] as const;

test("settings tabs are a real ARIA tablist with roving focus and arrow keys", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  const tablist = page.getByRole("tablist");
  await expect(tablist.getByRole("tab")).toHaveCount(4);
  for (const id of TAB_IDS) {
    const tab = page.locator(`#settings-tab-${id}`);
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(tab).toHaveAttribute("tabindex", "0");
    const panel = page.locator(`#settings-panel-${id}`);
    await expect(tab).toHaveAttribute("aria-controls", `settings-panel-${id}`);
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute("aria-labelledby", `settings-tab-${id}`);
    await expect(page.getByRole("tabpanel")).toHaveCount(1);
    // Roving tabindex: every other tab is out of the Tab order.
    await expect(page.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
  }
  await page.locator("#settings-tab-general").click();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("#settings-tab-game")).toBeFocused();
  await expect(page.locator("#settings-tab-game")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(page.locator("#settings-tab-data")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#settings-tab-general")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#settings-tab-data")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await expect(page.locator("#settings-tab-general")).toHaveAttribute("aria-selected", "true");
});

test("the last tab is remembered for the session and Esc closes", async ({ page }) => {
  await page.goto("/");
  await openSettings(page, "look");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Настройки" })).toBeHidden();
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.locator("#settings-tab-look")).toHaveAttribute("aria-selected", "true");
});

test("the data tab leads with backup and restore; reset sits in the danger zone", async ({
  page,
}) => {
  await page.goto("/");
  await openSettings(page, "general");
  await expect(page.getByRole("button", { name: "Сбросить настройки" })).toBeHidden();
  await openSettings(page, "data");
  await expect(page.getByTestId("export-backup")).toBeVisible();
  await expect(page.getByTestId("restore-backup")).toBeVisible();
  await expect(page.getByText("Экспортируйте его в редакторе")).toBeVisible();
  const danger = page.getByRole("heading", { name: /Опасная зона/ });
  await expect(danger).toBeVisible();
  const reset = page.getByRole("button", { name: "Сбросить настройки" });
  const [dangerBox, resetBox] = [await danger.boundingBox(), await reset.boundingBox()];
  expect(resetBox?.y ?? 0).toBeGreaterThan(dangerBox?.y ?? 1e9);
  await reset.click();
  const confirm = page.getByRole("alertdialog", { name: "Сбросить настройки?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Отмена" }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Настройки" })).toBeVisible();
});

test("the storage summary is one line with the grid behind Details", async ({ page }) => {
  await page.goto("/");
  await openSettings(page, "data");
  await expect(page.locator(".settings-storage-line")).toBeVisible();
  await expect(page.getByTestId("storage-stats")).toBeHidden();
  await page.getByText("Подробнее").click();
  await expect(page.getByTestId("storage-stats")).toBeVisible();
});

test("the keyboard shortcuts sheet opens from the header and with ?", async ({ page }) => {
  await page.goto("/");
  await openSettings(page, "game");
  const sheet = page.getByRole("dialog", { name: "Горячие клавиши" });
  await page.getByRole("button", { name: /Горячие клавиши/ }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("F10")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Настройки" })).toBeVisible();
  // Typing a «?» into a control never opens it.
  await page.getByTestId("timer-seconds").focus();
  await page.keyboard.press("?");
  await expect(sheet).toBeHidden();
  await page.locator("#settings-tab-game").focus();
  await page.keyboard.press("?");
  await expect(sheet).toBeVisible();
});

for (const size of [
  { width: 960, height: 540 },
  { width: 1280, height: 720 },
]) {
  for (const theme of ["Тёмная", "Светлая"] as const) {
    test(`every settings tab fits and is axe-clean at ${size.width}x${size.height} ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await page.goto("/");
      await openSettings(page, "general");
      await page.getByRole("button", { name: theme }).click();
      const dialog = page.getByRole("dialog", { name: "Настройки" });
      let height = 0;
      for (const id of TAB_IDS) {
        await openSettings(page, id);
        const box = await dialog.boundingBox();
        expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
        expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(size.width + 1);
        expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(size.height + 1);
        // Stable height: switching tabs never resizes the dialog.
        if (height) expect(box?.height).toBe(height);
        height = box?.height ?? 0;
        const overflow = await page.evaluate(() => {
          const pane = document.querySelector<HTMLElement>(".settings-pane:not([hidden])");
          return {
            page: document.documentElement.scrollWidth - window.innerWidth,
            pane: (pane?.scrollWidth ?? 0) - (pane?.clientWidth ?? 0),
          };
        });
        expect(overflow.page).toBeLessThanOrEqual(1);
        expect(overflow.pane).toBeLessThanOrEqual(1);
        const results = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .analyze();
        expect(
          results.violations.map(
            (v) =>
              `${id}: ${v.id} ${v.nodes.map((n) => n.target + " " + n.any.map((a) => a.message).join()).join("|")}`,
          ),
        ).toEqual([]);
      }
    });
  }
}

test("storage stats are not read before the Data tab is first shown", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Настройки" }).click();
  await expect(page.locator("#settings-tab-general")).toBeFocused();
  await expect(page.locator(".settings-storage-line")).toHaveCount(0);
  await openSettings(page, "data");
  await expect(page.locator(".settings-storage-line")).toBeVisible();
});
