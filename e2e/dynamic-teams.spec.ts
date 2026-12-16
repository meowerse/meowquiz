import AxeBuilder from "@axe-core/playwright";
import { expect, expectTouchClean, savedText, settled, test, type Page } from "./fixtures";

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function startBoard(page: Page, names: string[]): Promise<void> {
  await page.goto("/");
  await page.getByTestId("start-game").click();
  const stepper = page.getByRole("group", { name: "Количество команд" });
  for (let count = 2; count < names.length; count += 1) {
    await stepper.getByRole("button").last().click();
  }
  for (const [index, name] of names.entries()) {
    await page.getByTestId(`team-name-${index}`).fill(name);
  }
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
}

const rowNames = (page: Page): Promise<(string | null)[]> =>
  page
    .getByTestId("team-dialog")
    .getByTestId("team-row")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-team-name")));

async function clean(page: Page, fit = false): Promise<void> {
  await settled(page);
  await expectTouchClean(page);
  if (fit) {
    const overflowY = await page.evaluate(
      () => document.documentElement.scrollHeight - innerHeight,
    );
    expect(overflowY).toBeLessThanOrEqual(1);
  }
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(results.violations).toEqual([]);
}

test("host manages teams mid-game: add, rename, recolor, reorder, score, remove, archive/restore and projector sync", async ({
  page,
  context,
}) => {
  await startBoard(page, ["Альфа", "Бета", "Гамма"]);
  const viewer = await context.newPage();
  await viewer.setViewportSize({ width: 1280, height: 720 });
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  await expect(page.getByTestId("host-rail")).toBeVisible();
  // Quick +/-100 scoring stays available for six teams or fewer.
  await expect(page.getByRole("button", { name: "Добавить 100: Альфа" })).toBeVisible();

  await page.getByRole("button", { name: "Команды" }).click();
  const dialog = page.getByTestId("team-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("team-row")).toHaveCount(3);

  // Add starts at zero and appends to the end of the turn order.
  await dialog.getByTestId("team-add").click();
  await expect(dialog.getByTestId("team-row")).toHaveCount(4);
  expect(await rowNames(page)).toEqual(["Альфа", "Бета", "Гамма", "Команда 4"]);
  const added = dialog.locator('[data-testid="team-row"][data-team-name="Команда 4"]');
  await expect(added.locator(".team-manage-score")).toContainText("0");

  // Rename validates uniqueness, then saves.
  await added.getByRole("button", { name: "Переименовать: Команда 4" }).click();
  const input = added.getByTestId("team-rename-input");
  await input.fill("Альфа");
  await added.getByTestId("team-rename-save").click();
  await expect(added.getByRole("alert")).toHaveText("Такое название уже есть");
  await input.fill("Дельта");
  await added.getByTestId("team-rename-save").click();
  const delta = dialog.locator('[data-testid="team-row"][data-team-name="Дельта"]');
  await expect(delta).toBeVisible();

  // Recolor changes the numbered badge too: colour is never the only cue.
  await delta.getByRole("combobox", { name: "Цвет: Дельта" }).selectOption("4");
  await expect(delta.locator(".team-dot")).toHaveClass(/team-dot-5/);
  await expect(delta.locator(".team-dot")).toHaveAttribute("data-n", "5");

  // Reorder moves the row but the current team keeps the turn.
  await delta.getByRole("button", { name: "Выше: Дельта" }).click();
  expect(await rowNames(page)).toEqual(["Альфа", "Бета", "Дельта", "Гамма"]);
  await expect(
    dialog.locator('[data-team-name="Альфа"]').getByTestId("team-current-badge"),
  ).toBeVisible();

  // Score adjustment updates the dialog and the projector live.
  await dialog
    .locator('[data-team-name="Альфа"]')
    .getByRole("button", { name: "Плюс 100: Альфа" })
    .click();
  await expect(dialog.locator('[data-team-name="Альфа"] .team-manage-score')).toContainText("100");
  await expect(viewer.locator(".scoreboard-item").filter({ hasText: "Альфа" })).toContainText(
    "100",
  );

  // An unused team can be removed; a scoring team gets archive instead.
  await expect(
    dialog.locator('[data-team-name="Гамма"]').getByRole("button", { name: "Удалить: Гамма" }),
  ).toBeVisible();
  await expect(
    dialog.locator('[data-team-name="Альфа"]').getByRole("button", { name: "Удалить: Альфа" }),
  ).toHaveCount(0);
  await dialog
    .locator('[data-team-name="Гамма"]')
    .getByRole("button", { name: "Удалить: Гамма" })
    .click();
  await expect(dialog.getByTestId("team-row")).toHaveCount(3);

  await dialog
    .locator('[data-team-name="Альфа"]')
    .getByRole("button", { name: "В архив: Альфа" })
    .click();
  await expect(dialog.getByTestId("team-archived-row")).toHaveCount(1);
  await expect(dialog.getByTestId("team-archived-row")).toContainText("Альфа");
  await expect(dialog.getByTestId("team-archived-row")).toContainText("100");
  await expect(viewer.locator(".scoreboard-item").filter({ hasText: "Альфа" })).toHaveCount(0);
  await expect(viewer.locator(".scoreboard-item")).toHaveCount(2);

  // Saved state keeps ids, order, colour and archived state across a reload.
  await dialog.getByTestId("team-dialog-done").click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => savedText(page)).toContain('"archived":true');
  await page.reload();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByRole("button", { name: "Команды" }).click();
  await expect(page.getByTestId("team-archived-row")).toContainText("Альфа");
  const reloadedDelta = page.locator('[data-testid="team-row"][data-team-name="Дельта"]');
  await expect(reloadedDelta.locator(".team-dot")).toHaveAttribute("data-n", "5");
  expect(await rowNames(page)).toEqual(["Бета", "Дельта"]);

  // Restoring puts the team back at its saved position with its score.
  await page.getByRole("button", { name: "Вернуть из архива: Альфа" }).click();
  await expect(page.getByTestId("team-archived-row")).toHaveCount(0);
  expect(await rowNames(page)).toEqual(["Альфа", "Бета", "Дельта"]);
  await expect(
    page.locator('[data-testid="team-row"][data-team-name="Альфа"] .team-manage-score'),
  ).toContainText("100");
});

test("undo of the last resolution works after reorder and archive", async ({ page }) => {
  await startBoard(page, ["Альфа", "Бета", "Гамма"]);
  await page.getByTestId("tile-0-0").click();
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await page.getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();

  await page.getByRole("button", { name: "Команды" }).click();
  const dialog = page.getByTestId("team-dialog");
  await dialog.getByRole("button", { name: "Выше: Бета" }).click();
  expect(await rowNames(page)).toEqual(["Бета", "Альфа", "Гамма"]);
  await dialog
    .locator('[data-team-name="Альфа"]')
    .getByRole("button", { name: "В архив: Альфа" })
    .click();
  await expect(dialog.getByTestId("team-archived-row")).toContainText("Альфа");
  await dialog.getByTestId("team-dialog-done").click();

  await page.getByTestId("undo").click();
  await expect(page.getByTestId("tile-0-0")).toBeEnabled();
  await page.getByRole("button", { name: "Команды" }).click();
  await expect(page.getByTestId("team-archived-row").locator(".team-manage-score")).toContainText(
    "0",
  );
  await page.getByRole("button", { name: "Вернуть из архива: Альфа" }).click();
  await expect(
    page.locator('[data-testid="team-row"][data-team-name="Альфа"] .team-manage-score'),
  ).toContainText("0");
});

for (const viewport of [
  { width: 375, height: 667 },
  { width: 1280, height: 720 },
]) {
  test(`12 teams fit, stay touchable and axe clean at ${viewport.width}x${viewport.height}`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize(viewport);
    await startBoard(
      page,
      Array.from({ length: 12 }, (_, index) => `Команда ${index + 1}`),
    );
    const viewer = await context.newPage();
    await viewer.setViewportSize(viewport);
    await viewer.goto("/viewer");
    await expect(viewer.getByTestId("viewer-board")).toBeVisible();
    await expect(page.getByTestId("host-rail")).toBeVisible();
    // Above six teams the rail compacts: no per-team +/-100, the dialogs are the clear path.
    await expect(page.getByTestId("host-rail").getByRole("button", { name: /100:/ })).toHaveCount(
      0,
    );
    await expect(page.getByRole("button", { name: "Команды" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Изменить счёт" })).toBeVisible();
    await clean(page, true);
    await clean(viewer);

    await page.getByRole("button", { name: "Команды" }).click();
    const dialog = page.getByTestId("team-dialog");
    await expect(dialog.getByTestId("team-row")).toHaveCount(12);
    await expect(dialog.getByTestId("team-add")).toBeDisabled();
    await expect(dialog.getByTestId("team-limit")).toBeVisible();
    await clean(page, true);
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.x ?? 0) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= viewport.width + 1).toBe(
      true,
    );
    await dialog.getByTestId("team-dialog-done").click();
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "Изменить счёт" }).click();
    await expect(page.getByRole("dialog").locator(".score-edit-row")).toHaveCount(12);
    await clean(page, true);
    await page.getByRole("button", { name: "Готово" }).click();
  });
}
