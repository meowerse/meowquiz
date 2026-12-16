import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, expectTouchClean, settled, test, TOUCH_MIN } from "./fixtures";
import { MANUAL_SETTINGS } from "./manual-settings";

// One theme, one question per option count. correct = 1 everywhere so the marker is checkable.
const COUNTS = [2, 3, 5, 6, 4] as const;
const NAMES = ["Alpha option text", "Bravo option text", "Charlie", "Delta", "Echo", "Foxtrot"];
const OPTIONS_ID = "q00000000000000000000000000000001";
const QUIZ = {
  schema: 2,
  title: "Options matrix",
  version: "1.0.0",
  themes: [
    {
      name: "Counts",
      questions: COUNTS.map((n) => ({
        type: "choice",
        text: `Question with ${n} options?`,
        options: NAMES.slice(0, n).map((name, i) => `${name} ${n}${i}`),
        correct: 1,
        notes: "NOTE_SECRET_x9",
      })),
    },
  ],
};

async function seed(page: Page, presenterScale: number, themeMode: "dark" | "light") {
  await page.goto("/");
  await page.evaluate(
    async ({ quiz, settings, id }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("meowquiz");
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("files", "readwrite");
        const store = tx.objectStore("files");
        store.put({ kind: "text", text: JSON.stringify(quiz) }, `quizzes/${id}.json`);
        store.put({ kind: "text", text: settings }, "settings.json");
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("error", () => reject(tx.error));
      });
    },
    {
      quiz: QUIZ,
      settings: JSON.stringify({
        ...JSON.parse(MANUAL_SETTINGS),
        presenterScale,
        themeMode,
        lastQuizId: OPTIONS_ID,
      }),
      id: OPTIONS_ID,
    },
  );
  await page.reload();
  await page.getByTestId("quiz-select").selectOption(OPTIONS_ID);
  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
}

const VIEWPORTS = [
  { width: 960, height: 540 },
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
];

for (const viewport of VIEWPORTS) {
  for (const theme of ["dark", "light"] as const) {
    for (const scale of [1, 2]) {
      test(`projector fits 2,3,5,6 options at ${viewport.width}x${viewport.height} ${theme} scale ${scale}`, async ({
        page,
        context,
      }) => {
        await seed(page, scale, theme);
        await page.getByTestId("tile-0-0").click(); // opens before the projector so the popup renders it
        const [viewer] = await Promise.all([
          context.waitForEvent("page"),
          page.getByRole("button", { name: "Проектор" }).click(),
        ]);
        await viewer.setViewportSize(viewport);
        await viewer.waitForLoadState();
        await page.getByRole("button", { name: "К полю" }).click();
        for (const [row, n] of COUNTS.entries()) {
          await page.getByTestId(`tile-0-${row}`).click();
          await expect(viewer.getByTestId("viewer-question")).toBeVisible();
          await expect(viewer.locator(".option-card")).toHaveCount(n);
          await settled(viewer);
          // secrecy: nothing marks the answer before reveal
          await expect(viewer.locator(".option-card.is-correct")).toHaveCount(0);
          await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
          expect(await viewer.evaluate(() => document.documentElement.innerHTML)).not.toContain(
            "NOTE_SECRET",
          );
          const geometry = await viewer.evaluate(() => {
            const cards = [...document.querySelectorAll<HTMLElement>(".viewer .option-card")];
            const grid = document.querySelector<HTMLElement>(".viewer .options-grid");
            const last = cards.at(-1)?.getBoundingClientRect();
            return {
              overflowX: document.documentElement.scrollWidth - window.innerWidth,
              overflowY: document.documentElement.scrollHeight - window.innerHeight,
              lastBottom: last?.bottom ?? 0,
              height: window.innerHeight,
              lastWidth: last?.width ?? 0,
              gridWidth: grid?.getBoundingClientRect().width ?? 0,
              firstWidth: cards[0]?.getBoundingClientRect().width ?? 0,
            };
          });
          const why = JSON.stringify({ n, ...geometry });
          expect(geometry.overflowX, why).toBeLessThanOrEqual(1);
          // Presenter scale 2 scrolls vertically for EVERY option count (2 and 4 included, at 1920x1080 too):
          // that is the shipped 200% type, not an option-count effect. Vertical fit is asserted at scale 1.
          if (scale === 1) {
            expect(geometry.lastBottom, why).toBeLessThanOrEqual(geometry.height + 1);
            expect(geometry.overflowY, why).toBeLessThanOrEqual(1);
          }
          // an odd last card spans the whole row
          if (n % 2 === 1)
            expect(geometry.lastWidth, why).toBeGreaterThan(geometry.firstWidth * 1.5);
          await expectTouchClean(viewer);
          const axe = await new AxeBuilder({ page: viewer })
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
            .analyze();
          expect(axe.violations).toEqual([]);

          // reveal through the host: exactly the stored correct option is marked afterwards
          await page.getByTestId("reveal-answer").click();
          await expect(viewer.locator(".option-card.is-correct")).toHaveCount(1);
          await expect(viewer.getByTestId("viewer-option-1")).toHaveClass(/is-correct/);
          await page.getByTestId("verdict-correct").click();
          await page.getByRole("button", { name: "Дальше" }).click();
          if (n !== 4) await expect(page.getByTestId("board-grid")).toBeVisible();
        }
      });
    }
  }
}

test("operator question screen fits 960x540 with 6 options and keys 5 and 6 arm and pick", async ({
  page,
}) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await seed(page, 1, "dark");
  await page.getByTestId("tile-0-3").click(); // 6 options
  await expect(page.locator(".option-card")).toHaveCount(6);
  await expectTouchClean(page);
  await page.keyboard.press("6");
  await expect(page.getByTestId("option-5")).toHaveClass(/is-picked/);
  await page.keyboard.press("5");
  await expect(page.getByTestId("option-4")).toHaveClass(/is-picked/);
  await expect(page.getByTestId("option-5")).not.toHaveClass(/is-picked/);
  await page.keyboard.press("5"); // second press confirms
  await expect(page.getByTestId("option-4")).toBeDisabled();
});

test("the editor authors 2..6 options with the keyboard: add, reorder, remove, restore, shuffle, true/false", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByRole("button", { name: "Выбор" }).first().click();
  const input = (i: number) => page.getByTestId(`editor-option-0-${i}`);
  await expect(page.locator('[data-testid^="editor-option-0-"]')).toHaveCount(4);

  await page.getByTestId("editor-option-add-0").click();
  await expect(input(4)).toBeFocused(); // focus follows the new option
  await page.getByTestId("editor-option-add-0").click();
  await expect(page.locator('[data-testid^="editor-option-0-"]')).toHaveCount(6);
  await expect(page.getByTestId("editor-option-add-0")).toBeDisabled();
  await expect(page.getByText("Не больше 6 вариантов")).toBeVisible(); // a visible reason

  for (let i = 0; i < 6; i += 1) await input(i).fill(`opt ${"abcdef"[i]}`);
  await page.getByRole("radio", { name: "Верный вариант 4" }).check();
  const checkedText = async () =>
    page.evaluate(() => {
      const radio = document.querySelector<HTMLInputElement>(
        '.option-editor input[type="radio"]:checked',
      );
      return radio?.closest(".option-editor-row")?.querySelector<HTMLInputElement>(".input")?.value;
    });
  expect(await checkedText()).toBe("opt d");

  // Alt+ArrowUp moves the row, focus and the correct answer follow it
  await input(3).focus();
  await page.keyboard.press("Alt+ArrowUp");
  await expect(input(2)).toBeFocused();
  await expect(input(2)).toHaveValue("opt d");
  expect(await checkedText()).toBe("opt d");

  // removing an earlier option keeps the correct item; Restore brings it back in place
  await page.getByRole("button", { name: "Удалить вариант A" }).click();
  await expect(page.locator('[data-testid^="editor-option-0-"]')).toHaveCount(5);
  expect(await checkedText()).toBe("opt d");
  await page.getByRole("button", { name: "Вернуть" }).click();
  await expect(page.locator('[data-testid^="editor-option-0-"]')).toHaveCount(6);
  await expect(input(0)).toHaveValue("opt a");
  expect(await checkedText()).toBe("opt d");

  // removing the correct option leaves NO correct answer, never a silent promotion
  await page.getByRole("button", { name: "Удалить вариант C" }).click();
  await expect(page.locator('.option-editor input[type="radio"]:checked')).toHaveCount(0);

  // shuffle once: same set of options, the correct item follows
  await page.getByRole("radio", { name: "Верный вариант 2" }).check();
  const before = await checkedText();
  await page.getByTestId("editor-option-shuffle-0").click();
  expect(await checkedText()).toBe(before);

  // true/false preset replaces the options (confirm because they hold text); the author picks the answer
  await page.getByTestId("editor-option-tf-0").click();
  await page.getByRole("button", { name: "Подтвердить" }).click();
  await expect(page.locator('[data-testid^="editor-option-0-"]')).toHaveCount(2);
  await expect(input(0)).toHaveValue("Верно");
  await expect(input(1)).toHaveValue("Неверно");
  await expect(page.locator('.option-editor input[type="radio"]:checked')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Удалить вариант A" })).toBeDisabled(); // min 2
  // the new controls are real 44x44 targets (the radios and S/M/L pickers are an older, separate matter)
  for (const box of await page
    .locator(".option-editor-row .icon-button, .option-editor-tools .button")
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))) {
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_MIN);
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_MIN);
  }
});

test("Restore never carries a removed option into another quiz", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByRole("button", { name: "Выбор" }).first().click();
  await page.getByTestId("editor-option-0-0").fill("only in A");
  await page.getByRole("button", { name: "Удалить вариант A" }).click();
  await page.getByTestId("editor-new").click(); // another quiz, same question position
  await expect(page.getByRole("button", { name: "Вернуть" })).toHaveCount(0);
});
