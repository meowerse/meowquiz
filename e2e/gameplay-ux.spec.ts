import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  expectTouchClean,
  openSettings,
  settled,
  startGame,
  test,
  type Page,
} from "./fixtures";

async function configureTimer(page: Page, seconds: string, autostart: string): Promise<void> {
  await page.goto("/");
  await openSettings(page, "game");
  // The autostart select is disabled without a timer, so set it while one exists.
  await page.getByTestId("timer-seconds").selectOption("30");
  await page.getByTestId("timer-autostart").selectOption(autostart);
  await page.getByTestId("timer-seconds").selectOption(seconds);
  await page.getByRole("button", { name: "Готово" }).click();
}

test("timer autostart: visible read-delay, then it runs on its own; nothing is revealed", async ({
  page,
}) => {
  await configureTimer(page, "30", "3");
  await startGame(page, { tile: "tile-0-1" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();

  await expect(page.getByTestId("operator-timer-wait")).toBeVisible();
  await expect(viewer.getByTestId("viewer-timer")).toHaveAttribute("data-timer-state", "waiting");
  await expect(viewer.getByTestId("viewer-timer")).toContainText("Ожидание");
  await expect(viewer.getByTestId("viewer-timer")).toContainText("0:30");

  await expect(viewer.getByTestId("viewer-timer")).not.toHaveAttribute(
    "data-timer-state",
    "waiting",
    { timeout: 8000 },
  );
  await expect(viewer.getByTestId("viewer-timer")).toContainText(/0:(2\d)/);
  await expect(page.getByTestId("operator-timer")).toContainText(/0:(2\d)/);
  await expect(page.getByTestId("operator-timer-wait")).toHaveCount(0);
  // The timer never reveals or judges by itself.
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(page.getByTestId("host-answer-state")).toHaveText("Не видно зрителям");

  // A reload on /play restores the game with the same running timer.
  await page.reload();
  await expect(page.getByTestId("operator-timer")).toContainText(/0:(2\d)/);
});

test("timer autostart can be cancelled during the read-delay and stays manual", async ({
  page,
}) => {
  await configureTimer(page, "30", "10");
  await startGame(page, { tile: "tile-0-1" });
  await expect(page.getByTestId("operator-timer-wait")).toBeVisible();
  await page.getByRole("button", { name: "Отменить автозапуск" }).click();
  await expect(page.getByTestId("operator-timer-wait")).toHaveCount(0);
  await expect(page.getByTestId("operator-timer")).toContainText("0:30");
  await expect(page.getByRole("button", { name: "Продолжить таймер" })).toBeVisible();
});

test("the default is manual: no countdown starts without the host", async ({ page }) => {
  await configureTimer(page, "30", "0");
  await startGame(page, { tile: "tile-0-1" });
  await expect(page.getByTestId("timer-start")).toBeVisible();
  await expect(page.getByTestId("operator-timer")).toHaveCount(0);
});

test("no timer configured: autostart never creates one", async ({ page }) => {
  await configureTimer(page, "0", "5");
  await startGame(page, { tile: "tile-0-1" });
  await expect(page.getByTestId("timer-start")).toHaveCount(0);
  await expect(page.getByTestId("operator-timer")).toHaveCount(0);
});

async function leaveGameUnfinished(page: Page): Promise<void> {
  await startGame(page, { tile: "tile-0-0" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await page.getByRole("button", { name: "Дальше" }).click();
  await page.getByRole("button", { name: "Меню" }).click();
  await page.getByRole("button", { name: "Сохранить и выйти" }).click();
  await expect(page.getByTestId("resume-game")).toBeVisible();
}

test("unfinished game: delete asks first, defaults to cancel, and touches only the game", async ({
  page,
}) => {
  await leaveGameUnfinished(page);
  await page.getByTestId("delete-saved").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Удалить игру?");
  await expect(dialog).toContainText("безвозвратно");
  await expect(dialog.getByRole("button", { name: "Отмена" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("resume-game")).toBeVisible();

  await page.getByTestId("delete-saved").click();
  await page.getByRole("button", { name: "Удалить игру", exact: true }).click();
  await expect(page.getByTestId("resume-game")).toHaveCount(0);
  // The quizzes survive and the deletion survives a reload.
  await page.reload();
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await expect(page.getByTestId("resume-game")).toHaveCount(0);
  await expect(page.getByTestId("quiz-select").locator("option")).not.toHaveCount(0);
});

test("unfinished game: finish goes to results and keeps the score", async ({ page }) => {
  await leaveGameUnfinished(page);
  await page.getByTestId("finish-saved").click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Отмена" })).toBeFocused();
  await page.getByRole("button", { name: "Завершить игру", exact: true }).click();
  const main = page.getByRole("main");
  await expect(main).toContainText("Альфа");
  await expect(main).toContainText("100");
});

for (const size of [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test(`saved game actions are touch-sized and axe clean at ${size.width}`, async ({ page }) => {
    await page.setViewportSize(size);
    await leaveGameUnfinished(page);
    await expectTouchClean(page);
    await settled(page);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .analyze()
      ).violations,
    ).toEqual([]);
    await page.getByTestId("delete-saved").click();
    await settled(page);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .analyze()
      ).violations,
    ).toEqual([]);
  });
}

test("projector verdict: big word, icon-only tag with screen-reader label, nothing before reveal", async ({
  page,
}) => {
  await startGame(page, { tile: "tile-0-0" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.setViewportSize({ width: 1280, height: 720 });
  await expect(viewer.getByTestId("viewer-option-0")).toBeVisible();
  await expect(viewer.locator(".option-verdict")).toHaveCount(0);

  await page.getByTestId("option-0").click();
  const verdict = viewer.getByTestId("viewer-option-verdict-0");
  await expect(verdict).toContainText("Верно");
  await expect(verdict.locator("svg")).toHaveCount(1);
  expect(
    await verdict.evaluate((el) =>
      [...el.childNodes].some(
        (node) => node.nodeType === 1 && node.classList.contains("visually-hidden"),
      ),
    ),
  ).toBe(true);
  expect(
    await verdict.evaluate((el) =>
      [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim()),
    ),
  ).toBe(false);
  await page.getByTestId("verdict-correct").click();
  const headline = viewer.locator(".verdict-headline");
  await expect(headline).toHaveText("Верно");
  // Key status text must be >= ~4vh to read from the back of the room.
  const size = await headline.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(720 * 0.04);
});

test("projector correct option keeps its word whole beside the icon-only verdict", async ({
  page,
}) => {
  await startGame(page, { tile: "tile-2-2" });
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.setViewportSize({ width: 720, height: 720 });
  await expect(viewer.getByTestId("viewer-option-2")).toBeVisible();
  await page.getByTestId("option-2").click();
  await expect(viewer.getByTestId("viewer-option-verdict-2")).toContainText("Верно");
  const optionText = viewer.getByTestId("viewer-option-2").locator(".option-text");
  await expect(optionText).toHaveText("Паразиты");
  const lines = await optionText.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set(Array.from(range.getClientRects()).map((rect) => Math.round(rect.top))).size;
  });
  expect(lines).toBe(1);
  const box = await viewer.getByTestId("viewer-option-verdict-2").boundingBox();
  expect(box).not.toBeNull();
  expect(Math.abs((box?.width ?? 0) - (box?.height ?? 0))).toBeLessThanOrEqual(1);
});

function expectBox<T>(box: T | null): T {
  if (!box) throw new Error("element has no box");
  return box;
}

const RESUME_VIEWPORTS = [
  { width: 360, height: 740 },
  { width: 390, height: 844 },
  { width: 700, height: 900 },
  { width: 1280, height: 720 },
];

for (const locale of ["ru-RU", "en-US"]) {
  test.describe(`resume card layout ${locale}`, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });
    for (const size of RESUME_VIEWPORTS) {
      test(`${size.width}px: stacked, touchable, no overflow`, async ({ page }, info) => {
        await page.setViewportSize(size);
        await startGame(page);
        await page.goto("/");
        const card = page.locator(".resume-block");
        await expect(card).toBeVisible();
        if (size.width < 640) await expectTouchClean(page);
        const title = expectBox(await card.locator(".resume-title").boundingBox());
        const lineHeight = await card
          .locator(".resume-title")
          .evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
        expect(title.height).toBeLessThan(lineHeight * 1.5); // single line
        const box = expectBox(await card.boundingBox());
        for (const id of ["resume-game", "finish-saved", "delete-saved"]) {
          const b = expectBox(await card.getByTestId(id).boundingBox());
          expect(b.height).toBeGreaterThanOrEqual(43.5);
          expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
        }
        {
          // Actions sit below the progress bar, not beside the title.
          const bar = expectBox(await card.locator(".resume-progress").boundingBox());
          const first = expectBox(await card.getByTestId("resume-game").boundingBox());
          expect(first.y).toBeGreaterThanOrEqual(bar.y + bar.height);
        }
        await card.screenshot({
          path: info.outputPath(`resume-${locale}-${size.width}.png`),
        });
      });
    }
  });
}
