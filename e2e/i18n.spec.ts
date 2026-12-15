import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, expectTouchClean, openMenu, settled, startGame, test } from "./fixtures";

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const EN = { locale: "en-US", extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" } };
// The language names are the one place both scripts legitimately appear in the English UI.
const ALLOWED_CYRILLIC = ["Русский", "Язык / Language"];

async function cyrillicOnScreen(page: Page): Promise<string[]> {
  return page.evaluate((allowed) => {
    const found: string[] = [];
    const clean = (text: string): string => allowed.reduce((s, a) => s.split(a).join(""), text);
    const flag = (where: string, text: string | null): void => {
      if (text && /[Ѐ-ӿ]/.test(clean(text))) found.push(`${where}: ${text.slice(0, 60)}`);
    };
    flag("text", document.body.innerText);
    flag("title", document.title);
    for (const element of document.querySelectorAll("[aria-label],[title],[placeholder],[alt]")) {
      for (const name of ["aria-label", "title", "placeholder", "alt"]) {
        flag(`${element.tagName}[${name}]`, element.getAttribute(name));
      }
    }
    return found;
  }, ALLOWED_CYRILLIC);
}

async function expectEnglishOnly(page: Page): Promise<void> {
  await settled(page);
  expect(await cyrillicOnScreen(page)).toEqual([]);
}

async function scan(target: Page): Promise<void> {
  await settled(target);
  const results = await new AxeBuilder({ page: target }).withTags(AXE_TAGS).analyze();
  expect(results.violations).toEqual([]);
}

async function openSettings(page: Page, tab = "general"): Promise<void> {
  await page.getByRole("button", { name: /^(Settings|Настройки)$/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.locator(`#settings-tab-${tab}`).click();
}

async function closeSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^(Done|Готово)$/ }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
}

async function setLanguage(
  page: Page,
  name: "Automatic" | "Автоматически" | "Русский" | "English",
) {
  await openSettings(page);
  await page.getByTestId("language-segmented").getByRole("button", { name, exact: true }).click();
  await closeSettings(page);
}

for (const [locale, expected] of [
  ["en-US", "en"],
  ["en-GB", "en"],
  ["de-DE", "en"],
  ["uk-UA", "en"],
  ["ru-RU", "ru"],
  ["ru", "ru"],
] as const) {
  test.describe(`autodetect ${locale}`, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });

    test(`resolves to ${expected}`, async ({ page }) => {
      await openMenu(page);
      await expect(page.locator("html")).toHaveAttribute("lang", expected);
      await expect(page.getByTestId("start-game")).toHaveText(
        expected === "ru" ? "Начать игру" : "Start game",
      );
      await expect(page.getByTestId("quiz-select")).toHaveValue(
        expected === "ru" ? "Демо-набор" : "Demo quiz",
      );
    });
  });
}

test.describe("English UI", () => {
  test.use(EN);

  test("manual override persists across reload and Automatic returns to the system language", async ({
    page,
  }) => {
    await openMenu(page);
    await expect(page.getByTestId("start-game")).toHaveText("Start game");
    await setLanguage(page, "Русский");
    await expect(page.getByTestId("start-game")).toHaveText("Начать игру");
    await expect(page.locator("html")).toHaveAttribute("lang", "ru");

    await page.reload();
    await expect(page.getByTestId("start-game")).toHaveText("Начать игру");
    await expect(page.locator("html")).toHaveAttribute("lang", "ru");

    await setLanguage(page, "Автоматически");
    await expect(page.getByTestId("start-game")).toHaveText("Start game");
    await page.reload();
    await expect(page.getByTestId("start-game")).toHaveText("Start game");
  });

  test("the saved demo set is not duplicated or replaced by a language switch", async ({
    page,
  }) => {
    await openMenu(page);
    await setLanguage(page, "Русский");
    await page.reload();
    await expect(page.getByTestId("start-game")).toHaveText("Начать игру");
    const values = await page
      .getByTestId("quiz-select")
      .locator("option")
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    expect(values).toEqual(["Demo quiz"]);
  });

  test("the projector follows the host language live", async ({ page, context }) => {
    await openMenu(page);
    const viewer = await context.newPage();
    await viewer.goto("/viewer");
    await expect(viewer.getByTestId("viewer-waiting")).toContainText("Waiting for the game");
    await expect(viewer.locator("html")).toHaveAttribute("lang", "en");

    await setLanguage(page, "Русский");
    await expect(viewer.getByTestId("viewer-waiting")).toContainText("Ожидание игры");
    await expect(viewer.locator("html")).toHaveAttribute("lang", "ru");

    await setLanguage(page, "English");
    await expect(viewer.getByTestId("viewer-waiting")).toContainText("Waiting for the game");
  });

  test("the projector shows the board in the host language and no answer early", async ({
    page,
    context,
  }) => {
    await startGame(page, { teams: ["Alpha", "Beta"], tile: "tile-0-1" });
    const viewer = await context.newPage();
    await viewer.goto("/viewer");
    await expect(viewer.getByTestId("viewer-question")).toBeVisible();
    await expect(viewer.locator("body")).not.toContainText("1453");
    expect(await cyrillicOnScreen(viewer)).toEqual([]);
    await page.getByTestId("reveal-answer").click();
    await expect(viewer.locator("body")).toContainText("1453");
  });

  test("no Cyrillic on the main screens, dialogs and notices", async ({ page }) => {
    await openMenu(page);
    await expectEnglishOnly(page);
    expect(await page.title()).toBe("MeowQuiz");

    await openSettings(page);
    for (const tab of ["general", "game", "look", "data"]) {
      await page.locator(`#settings-tab-${tab}`).click();
      await expectEnglishOnly(page);
    }
    await page.getByRole("button", { name: "Reset settings" }).click();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Cancel" }).click();
    await closeSettings(page);

    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Delete quiz" }).click();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Cancel" }).click();
    // A fresh draft lists validation messages.
    await page.getByRole("button", { name: "New", exact: true }).click();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByTestId("editor-leave-cancel")).toBeFocused();
    await expectEnglishOnly(page);
    await page.getByTestId("editor-leave-discard").click();
    await expect(page.getByTestId("start-game")).toBeEnabled();

    await startGame(page, { teams: ["Alpha", "Beta"], tile: "tile-0-1" });
    await expectEnglishOnly(page);
    await page.getByTestId("reveal-answer").click();
    await expectEnglishOnly(page);
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expectEnglishOnly(page);

    await page.getByRole("button", { name: "Edit scores" }).click();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Finish game" }).click();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: "Finish", exact: true }).click();
    await expect(page.getByTestId("results")).toBeVisible();
    await expectEnglishOnly(page);
  });

  test("import and restore errors are English", async ({ page }) => {
    await openMenu(page);
    await openSettings(page, "data");
    await page.getByTestId("restore-input").setInputFiles({
      name: "broken.mquiz",
      mimeType: "application/zip",
      buffer: Buffer.from("not a zip"),
    });
    await expect(page.getByText("Could not read the ZIP archive")).toBeVisible();
    await expectEnglishOnly(page);
    await closeSettings(page);

    await page.getByTestId("open-editor").click();
    await page.getByTestId("bundle-input").setInputFiles({
      name: "broken.justquiz",
      mimeType: "application/zip",
      buffer: Buffer.from("not a zip"),
    });
    await expect(page.getByText("Could not read the ZIP archive").first()).toBeVisible();
    await expectEnglishOnly(page);
  });

  test("the unfinished-game card and its dialogs are English", async ({ page }) => {
    await startGame(page, { teams: ["Alpha", "Beta"], tile: "tile-0-1" });
    await page.getByRole("button", { name: "To the board" }).click();
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Save and leave" }).click();
    await expectEnglishOnly(page);
    await page.getByRole("button", { name: /^Delete the game/ }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await expectEnglishOnly(page);
  });

  test("viewer waiting screen is English", async ({ page }) => {
    await page.goto("/viewer");
    await expect(page.getByTestId("viewer-waiting")).toBeVisible();
    await expectEnglishOnly(page);
  });

  test("axe is clean in English on menu, settings, editor, board, question and projector", async ({
    page,
    context,
  }) => {
    await openMenu(page);
    await scan(page);
    await openSettings(page);
    await scan(page);
    await closeSettings(page);
    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    await scan(page);
    await page.getByRole("button", { name: "Menu" }).click();
    await startGame(page, { teams: ["Alpha", "Beta"], tile: "tile-0-1" });
    await scan(page);
    await page.getByRole("button", { name: "To the board" }).click();
    await scan(page);
    await page.getByTestId("tile-0-1").click();
    const viewer: Page = await context.newPage();
    await viewer.goto("/viewer");
    await expect(viewer.getByTestId("viewer-question")).toBeVisible();
    await scan(viewer);
  });
});

test.describe("language switch at runtime", () => {
  // English system language => the demo set is seeded in English; the UI is forced to Russian
  // first, so every string on screen after the switch must be re-rendered from the dictionary.
  test.use(EN);

  test("switching Russian to English mid-game leaves no stale Russian and keeps the game", async ({
    page,
  }) => {
    await openMenu(page);
    await setLanguage(page, "Русский");
    await startGame(page, { teams: ["Alpha", "Beta"], tile: "tile-0-1" });
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await page.getByRole("button", { name: "Дальше" }).click();
    await expect(page.getByTestId("board-grid")).toBeVisible();
    const score = await page.locator(".scoreboard-score").first().innerText();

    await setLanguage(page, "English");
    await expect(page.getByRole("button", { name: "Edit scores" })).toBeVisible();
    await expectEnglishOnly(page);
    await expect(page.locator(".scoreboard-score").first()).toHaveText(score);
    await expect(page.getByTestId("tile-0-1")).toBeDisabled();
    // The quiz summary is built as text when the library is listed; it must follow the switch.
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Save and leave" }).click();
    await expect(page.getByText("5 categories · 25 questions")).toBeVisible();
    await expectEnglishOnly(page);
  });
});

test.describe("English offline", () => {
  test.use(EN);

  test("both languages work offline after one visit", async ({ page, context }) => {
    await openMenu(page);
    await expect(page.getByTestId("offline-status")).toHaveText("Available offline");
    await expectEnglishOnly(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByTestId("offline-status")).toHaveText("Available offline");
    await setLanguage(page, "Русский");
    await expect(page.getByTestId("offline-status")).toHaveText("Доступно офлайн");
    await page.reload();
    await expect(page.getByTestId("start-game")).toHaveText("Начать игру");
    await context.setOffline(false);
  });
});

async function noClippedText(page: Page): Promise<void> {
  const clipped = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("button, h1, h2, h3, label, .field-label, .hint")]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        if (box.width === 0 || element.closest("[inert]")) return false;
        const overflow = getComputedStyle(element).overflowX;
        return overflow !== "visible" && element.scrollWidth > element.clientWidth + 1;
      })
      .map((element) => element.dataset.testid ?? element.textContent?.trim().slice(0, 40) ?? ""),
  );
  expect(clipped).toEqual([]);
}

test.describe("English layout on phones", () => {
  test.use(EN);
  const LONG_TEAM = "Extraordinarily Long Team Name Number One";

  for (const viewport of [
    { width: 320, height: 640 },
    { width: 390, height: 844 },
  ]) {
    test(`${viewport.width}px: every screen fits with long English strings`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const check = async (): Promise<void> => {
        await settled(page);
        await expectTouchClean(page);
        await noClippedText(page);
      };
      await openMenu(page);
      await check();
      await openSettings(page);
      await check();
      await closeSettings(page);
      await page.getByTestId("open-editor").click();
      await expect(page.getByTestId("editor-title")).toBeVisible();
      await check();
      await page.getByRole("button", { name: "Menu" }).click();
      await startGame(page, { teams: [LONG_TEAM, "Beta"], tile: "tile-0-1" });
      await check();
      await page.getByTestId("reveal-answer").click();
      await page.getByTestId("verdict-correct").click();
      await expect(page.getByTestId("verdict-screen")).toBeVisible();
      await check();
      await page.getByRole("button", { name: "Next" }).click();
      await expect(page.getByTestId("board-grid")).toBeVisible();
      await check();
      await page.getByRole("button", { name: "Edit scores" }).click();
      await check();
      await page.getByRole("button", { name: "Finish game" }).click();
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      await expect(page.getByTestId("results")).toBeVisible();
      await check();
    });
  }
});
