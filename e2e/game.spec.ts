import { expect, startGame, test } from "./fixtures";

test("operator drives the projector and the answer appears only after reveal", async ({
  page,
  context,
}) => {
  await startGame(page);
  await expect(page.getByTestId("question-stage")).toContainText("Константинополь");
  await expect(page.getByTestId("answer-panel")).toHaveCount(0);

  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(viewer.getByText("1453")).toHaveCount(0);
  await expect(viewer.getByRole("list", { name: "Счёт команд" }).getByText("Альфа")).toBeVisible();

  // With a projector connected the operator becomes a cockpit: the answer is
  // private on the host card until the host reveals it to the room.
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await expect(page.getByTestId("host-answer")).toContainText("1453");
  await expect(page.getByTestId("host-answer-state")).toHaveText("Не видно зрителям");
  await page.getByTestId("reveal-answer").click();
  await expect(page.getByTestId("host-answer-state")).toHaveText("Открыто зрителям");
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");

  // A projector opened after the reveal recovers the current state instantly.
  const late = await context.newPage();
  await late.goto("/viewer");
  await expect(late.getByTestId("viewer-answer")).toContainText("1453");

  await page.getByTestId("verdict-correct").click();
  await expect(page.getByTestId("verdict-bar")).toHaveAttribute("data-verdict", "correct");
  await expect(viewer.getByTestId("verdict-screen")).toHaveAttribute("data-verdict", "correct");
  await expect(viewer.getByTestId("verdict-screen")).toContainText("+200");
  await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  await expect(viewer.locator(".scoreboard")).toContainText("200");
  await expect(viewer.getByRole("list", { name: "Счёт команд" }).getByText("Бета")).toBeVisible();
});

test("a choice question reveals the correct card to the audience on pick", async ({
  page,
  context,
}) => {
  await startGame(page, { tile: "tile-0-0" });
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  await expect(viewer.getByTestId("viewer-option-0")).not.toHaveClass(/is-correct/);

  await page.getByTestId("option-0").click();
  await expect(viewer.getByTestId("viewer-option-0")).toHaveClass(/is-correct/);
  await expect(page.getByTestId("verdict-correct")).toBeVisible();
  await expect(viewer.getByTestId("viewer-answer")).toBeVisible();
});

test("a wrong choice pick marks the picked card red and the correct card green", async ({
  page,
  context,
}) => {
  await startGame(page, { tile: "tile-0-0" });
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();

  await page.getByTestId("option-1").click();
  await expect(viewer.getByTestId("viewer-option-1")).toHaveClass(/is-wrong/);
  await expect(viewer.getByTestId("viewer-option-0")).toHaveClass(/is-correct/);
  await expect(page.getByTestId("verdict-wrong")).toBeVisible();

  await page.getByTestId("verdict-wrong").click();
  await expect(page.getByTestId("verdict-bar")).toHaveAttribute("data-verdict", "wrong");
  await expect(viewer.getByTestId("verdict-screen")).toHaveAttribute("data-verdict", "wrong");
  await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.getByRole("list", { name: "Счёт команд" }).getByText("100")).toHaveCount(0);
});

test("undo restores the cell and the score on both screens", async ({ page, context }) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await expect(viewer.getByTestId("verdict-screen")).toBeVisible();
  await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(viewer.locator(".scoreboard")).toContainText("200");

  await page.getByTestId("undo").click();
  await expect(viewer.locator(".scoreboard")).not.toContainText("200");
  await page.getByTestId("tile-0-1").click();
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
});

test("question keyboard shortcuts work", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.keyboard.press("Space");
  await expect(page.getByTestId("answer-panel")).toBeVisible();
  await page.keyboard.press("1");
  await expect(page.getByTestId("verdict-screen")).toBeVisible();
  await page.keyboard.press(" ");
  await expect(page.getByTestId("board-grid")).toBeVisible();

  await page.getByTestId("tile-0-2").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("board-grid")).toBeVisible();

  await page.getByTestId("tile-0-0").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await page.keyboard.press("1");
  await expect(page.getByTestId("answer-panel")).toHaveCount(0);
  await page.keyboard.press("1");
  await expect(page.getByTestId("verdict-correct")).toBeVisible();
  await page.keyboard.press("1");
  await expect(page.getByTestId("verdict-screen")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("board-grid")).toBeVisible();
});

test("team names are rendered as text, never as HTML", async ({ page }) => {
  await startGame(page, {
    teams: ['<img src=x onerror="window.__xss=1">', "<b>bold</b>"],
    tile: "tile-0-0",
  });
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  await expect(page.locator("b")).toHaveCount(0);
  const injected = await page.evaluate(
    () => (window as unknown as Record<string, number | undefined>)["__xss"] ?? null,
  );
  expect(injected).toBeNull();
  await expect(page.getByText('<img src=x onerror="window.__xss=1">').first()).toBeVisible();
});

test("choice hint matches the keys and a stray key never reveals", async ({ page, context }) => {
  await startGame(page, { tile: "tile-0-0" });
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  const hint = page.locator(".host-card-hint");
  await expect(hint).toContainText("выбрать вариант");
  await expect(hint).not.toContainText("верно");

  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("host-answer-state")).toHaveText("Открыто зрителям");
  await expect(hint).toContainText("1 — верно");
});

test("a lone digit or Space does not reveal a choice question", async ({ page, context }) => {
  await startGame(page, { tile: "tile-0-0" });
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await page.keyboard.press("Space");
  await page.keyboard.press("1");
  await expect(page.getByTestId("host-answer-state")).toHaveText("Не видно зрителям");
  await expect(page.getByTestId("verdict-bar")).toHaveCount(0);
});

test("held keys and browser chords never confirm a choice pick", async ({ page, context }) => {
  await startGame(page, { tile: "tile-0-0" });
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(page.getByTestId("host-cockpit")).toBeVisible();
  await page.keyboard.press("1"); // arms option A
  await page.evaluate(() => {
    for (const init of [
      { key: "1", repeat: true },
      { key: "Enter", repeat: true },
      { key: "1", ctrlKey: true },
    ]) {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true }));
    }
  });
  await expect(page.getByTestId("host-answer-state")).toHaveText("Не видно зрителям");
  await expect(page.getByTestId("verdict-bar")).toHaveCount(0);
});

test("text question hint names Space", async ({ page, context }) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(page.locator(".host-card-hint")).toContainText("Пробел — показать ответ");
});

test("Esc after a reveal asks, then closes the question as played", async ({ page }) => {
  await startGame(page);
  await page.getByTestId("reveal-answer").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toContainText("засчитан");
  await page.getByRole("button", { name: "Отмена" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Закрыть без очков" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.getByTestId("tile-0-1")).toBeDisabled();
});

test("a new game asks before replacing an unfinished saved game", async ({ page }) => {
  await startGame(page);
  await page.reload();
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeVisible();
  await page.getByTestId("start-game").click();
  await expect(page.getByRole("dialog")).toContainText("заменена");
  await page.getByRole("button", { name: "Отмена" }).click();
  await expect(page.getByTestId("team-name-0")).toHaveCount(0);
  await page.getByTestId("start-game").click();
  await page.getByRole("button", { name: "Новая игра" }).last().click();
  await expect(page.getByTestId("team-name-0")).toBeVisible();
});

test("without a projector the verdict fills this window and can be undone", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  const screen = page.getByTestId("verdict-screen");
  await expect(screen).toHaveAttribute("data-verdict", "correct");
  await expect(page.getByTestId("verdict-bar")).toHaveCount(0);
  const box = await screen.boundingBox();
  const viewport = page.viewportSize();
  expect(box?.width ?? 0).toBeGreaterThanOrEqual((viewport?.width ?? 1) - 1);
  expect(box?.height ?? 0).toBeGreaterThanOrEqual((viewport?.height ?? 1) - 1);
  // Modal: the board behind is unreachable, and Enter on a focused Отменить undoes
  // (it must not fall through to the global "continue" shortcut).
  await expect(page.locator(".app").first()).toHaveJSProperty("inert", true);
  await screen.getByRole("button", { name: "Отменить" }).focus();
  await page.keyboard.press("Enter");
  await expect(screen).toHaveCount(0);
  await page.getByTestId("tile-0-1").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
});

test("the full-screen verdict traps Tab, continues on Escape and restores focus", async ({
  page,
}) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  const screen = page.getByTestId("verdict-screen");
  const undo = screen.getByRole("button", { name: "Отменить" });
  const next = screen.getByRole("button", { name: "Дальше" });
  await expect(next).toBeFocused();
  // Tab and Shift+Tab cycle inside the verdict; focus never leaves it.
  await page.keyboard.press("Tab");
  await expect(undo).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(next).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(undo).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(next).toBeFocused();
  // Escape continues even while a button has focus; focus lands on the board.
  await page.keyboard.press("Escape");
  await expect(screen).toHaveCount(0);
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await expect(page.locator("main.app.board-screen")).toBeFocused();
  // Space on a focused Дальше continues (the button's own action).
  await page.getByTestId("tile-0-2").click();
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-wrong").click();
  await expect(next).toBeFocused();
  await page.keyboard.press("Space");
  await expect(screen).toHaveCount(0);
});

test("an operator re-render does not steal focus from the verdict's Отменить", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  const undo = page.getByTestId("verdict-screen").getByRole("button", { name: "Отменить" });
  await undo.focus();
  // A colour-scheme change re-renders the operator (new onContinue identity).
  await page.emulateMedia({ colorScheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(undo).toBeFocused();
  await expect(page.locator(".app").first()).toHaveJSProperty("inert", true);
});

test("a held Tab cannot leave the verdict", async ({ page }) => {
  await startGame(page, { tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  const screen = page.getByTestId("verdict-screen");
  await page.keyboard.down("Tab");
  await page.keyboard.down("Tab");
  await page.keyboard.down("Tab");
  await page.keyboard.up("Tab");
  expect(await screen.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});
