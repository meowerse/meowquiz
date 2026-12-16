import { expect, openMenu, openSettings, startGame, test } from "./fixtures";

test("skip link moves focus into the menu content", async ({ page }) => {
  await openMenu(page);
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Перейти к содержимому" });
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
});

test("editor category tabs rove with arrow keys and expose a labelled panel", async ({ page }) => {
  await openMenu(page);
  await page.getByTestId("open-editor").click();
  await expect(page.locator("main.editor-screen")).toBeFocused();
  const tablist = page.getByRole("tablist", { name: "Темы" });
  const tabs = tablist.getByRole("tab");
  await expect(tabs).toHaveCount(5);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(tabs.first()).toHaveAttribute("aria-controls", "editor-theme-panel");
  await expect(tabs.first()).toHaveAttribute("tabindex", "0");
  await expect(page.locator('main.editor-screen [role="tab"][tabindex="0"]')).toHaveCount(1);
  const panel = page.locator("#editor-theme-panel");
  await expect(panel).toHaveAttribute("role", "tabpanel");
  await expect(panel).toHaveAttribute("aria-labelledby", "editor-theme-tab-0");

  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(tabs.nth(1)).toHaveAttribute("tabindex", "0");
  await expect(panel).toHaveAttribute("aria-labelledby", "editor-theme-tab-1");
  await expect(page.getByTestId("editor-theme-name")).toHaveValue(await tabs.nth(1).innerText());

  await page.keyboard.press("End");
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tabs.first()).toBeFocused();
});

test("settings switch description is announced and keyboard toggles it", async ({ page }) => {
  await openMenu(page);
  await openSettings(page, "general");
  const motion = page.getByRole("switch", { name: "Меньше движения" });
  await expect(motion).toHaveAccessibleDescription("Отключает анимации и переходы");
  await motion.focus();
  await page.keyboard.press("Space");
  await expect(motion).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");

  const keysButton = page.getByRole("button", { name: /Горячие клавиши/ });
  await keysButton.click();
  await expect(page.getByRole("dialog", { name: "Горячие клавиши" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Горячие клавиши" })).toBeHidden();
  await expect(keysButton).toBeFocused();
});

test("operator and viewer timers are non-live timers and pause/resume from the keyboard", async ({
  page,
}) => {
  await page.clock.install();
  await openMenu(page);
  await openSettings(page, "game");
  await page.getByTestId("timer-seconds").selectOption("30");
  await page.getByRole("button", { name: "Готово" }).click();
  await startGame(page, { tile: "tile-0-1" });

  await page.getByTestId("timer-start").press("Enter");
  const timer = page.getByTestId("operator-timer");
  await expect(timer).toHaveAttribute("role", "timer");
  await expect(timer).toHaveAttribute("aria-live", "off");

  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  const viewerTimer = viewer.getByTestId("viewer-timer");
  await expect(viewerTimer).toHaveAttribute("role", "timer");
  await expect(viewerTimer).toHaveAttribute("aria-live", "off");

  await page.clock.fastForward(1200);
  const pause = page.getByRole("button", { name: "Пауза таймера" });
  await pause.focus();
  await page.keyboard.press("Enter");
  const resume = page.getByRole("button", { name: "Продолжить таймер" });
  await expect(resume).toBeVisible();
  const pausedAt = await timer.innerText();
  await page.clock.fastForward(3000);
  await expect(timer).toHaveText(pausedAt);

  await resume.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Пауза таймера" })).toBeVisible();
  await page.clock.fastForward(1200);
  await expect(timer).not.toHaveText(pausedAt);
  await page.getByRole("button", { name: "Сбросить таймер" }).click();
  await expect(timer).toContainText("0:30");
});

test("full-screen verdict dialog names the outcome and describes score and team", async ({
  page,
}) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  const dialog = page.getByRole("dialog", { name: "Верно" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription(/[+]\d+/);
  await expect(dialog).toHaveAccessibleDescription(/Альфа/);
});

test("team rename error is associated with its input", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByRole("button", { name: "К полю" }).click();
  await page.getByRole("button", { name: "Команды" }).click();
  const row = page.locator('[data-testid="team-row"][data-team-name="Бета"]');
  await row.getByRole("button", { name: "Переименовать: Бета" }).click();
  const input = row.getByTestId("team-rename-input");
  await input.fill("Альфа");
  await row.getByTestId("team-rename-save").click();
  const alert = row.getByRole("alert");
  await expect(alert).toHaveText("Такое название уже есть");
  const errorId = await alert.getAttribute("id");
  expect(errorId).toBeTruthy();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(input).toHaveAttribute("aria-describedby", errorId ?? "");
  await expect(input).toHaveAccessibleDescription("Такое название уже есть");
});

test("finishing the game early moves focus to the results screen and edits announce scores", async ({
  page,
}) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByRole("button", { name: "К полю" }).click();
  await page.getByRole("button", { name: "Изменить счёт" }).click();
  const scores = page.getByRole("dialog", { name: "Счёт" });
  const firstScore = scores.locator(".score-edit-value").first();
  await expect(firstScore).toHaveAttribute("aria-live", "polite");
  await expect(firstScore).toHaveAttribute("aria-atomic", "true");
  await expect(firstScore.locator(".visually-hidden")).toContainText("Альфа");
  await scores.getByRole("button", { name: "Плюс 100: Альфа" }).click();
  await expect(firstScore).toContainText("100");
  await scores.getByRole("button", { name: "Завершить игру" }).click();
  await page.getByRole("button", { name: "Завершить", exact: true }).click();
  await expect(page.getByTestId("results")).toBeVisible();
  await expect(page.locator("main.results-screen")).toBeFocused();
});

test("editor save feedback uses an always-present live region", async ({ page }) => {
  await openMenu(page);
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  const live = page.locator(".editor-feedback [role=status]").first();
  await expect(page.locator(".editor-feedback [role=status]")).toHaveCount(2);
  await expect(live).toHaveText("");
  await page.getByTestId("editor-title").fill("Live region test");
  await page.getByTestId("editor-save").click();
  await expect(live).toBeVisible();
  await expect(live).toContainText("Набор сохранён");
});

test("editor option removal uses an always-present live region", async ({ page }) => {
  await openMenu(page);
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByRole("button", { name: "Выбор" }).first().click();
  await page.getByTestId("editor-option-0-0").fill("option A");
  const statuses = page.locator(".editor-feedback [role=status]");
  await expect(statuses).toHaveCount(2);
  await expect(statuses.nth(1)).toHaveText("");
  await page.getByRole("button", { name: "Удалить вариант A" }).click();
  await expect(statuses.nth(1)).toContainText("Вариант A удалён");
  await page.getByRole("button", { name: "Вернуть" }).click();
  await expect(statuses).toHaveCount(2);
  await expect(statuses.nth(1)).toHaveText("");
});

test("team dialog and host rail announce score with team name", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByRole("button", { name: "К полю" }).click();
  await page.getByRole("button", { name: "Команды" }).click();
  const teams = page.getByRole("dialog", { name: "Команды" });
  const row = teams.locator('[data-testid="team-row"][data-team-name="Альфа"]');
  const teamScore = row.locator(".team-manage-score");
  await expect(teamScore).toHaveAttribute("aria-live", "polite");
  await expect(teamScore).toHaveAttribute("aria-atomic", "true");
  await expect(teamScore.locator(".visually-hidden")).toContainText("Альфа");
  await row.getByRole("button", { name: "Плюс 100: Альфа" }).click();
  await expect(teamScore).toContainText("100");
  await teams.getByTestId("team-dialog-done").click();

  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  const rail = page.getByTestId("host-rail");
  await expect(rail).toBeVisible();
  const hostRow = rail.locator(".host-team").filter({ hasText: "Альфа" });
  const hostScore = hostRow.locator(".host-team-score");
  await expect(hostScore).toHaveAttribute("aria-live", "polite");
  await expect(hostScore).toHaveAttribute("aria-atomic", "true");
  await expect(hostScore.locator(".visually-hidden")).toContainText("Альфа");
  await expect(hostScore).toContainText("100");
  await hostRow.getByRole("button", { name: "Добавить 100: Альфа" }).click();
  await expect(hostScore).toContainText("200");
});

test("results focus waits for a delayed dialog close and focus restoration", async ({ page }) => {
  await page.addInitScript(() => {
    const nativeClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.close = function (...args) {
      setTimeout(() => nativeClose.apply(this, args as []), 250);
    };
  });
  await startGame(page, { tile: "tile-0-1" });
  await page.getByRole("button", { name: "К полю" }).click();
  await page.getByRole("button", { name: "Изменить счёт" }).click();
  const scores = page.getByRole("dialog", { name: "Счёт" });
  await scores.getByRole("button", { name: "Завершить игру" }).click();
  await page.getByRole("button", { name: "Завершить", exact: true }).click();
  await expect(page.getByTestId("results")).toBeVisible();
  await expect(page.locator("main.results-screen")).toBeFocused();
});
