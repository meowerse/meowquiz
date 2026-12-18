import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, settled, test } from "./fixtures";
import { MANUAL_SETTINGS } from "./manual-settings";

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const QUIZ_ID = "q00000000000000000000000000000001";
const LONG_WORD = "Сверхдлинноесловобезпробеловвообщебезпереносов";
const LONG_THEME = "Биология и медицинские термины с длинным названием";
const LONG_OPTIONS = [
  "Бактерии",
  "Вирусы",
  "Паразиты",
  "Грибки",
  "Микоплазмы",
  "Электроэнцефалографический",
];
const QUIZ = {
  schema: 3,
  title: "Большой набор для проверки очень длинных названий и переносов",
  version: "1.0.0",
  themes: [
    {
      name: LONG_THEME,
      questions: [
        {
          type: "choice",
          text: "Какие организмы вызывают малярию и переносятся комарами?",
          options: LONG_OPTIONS,
          correct: 2,
          notes: "Заметка ведущего: уточните, что речь о простейших рода Plasmodium.",
        },
        {
          type: "choice",
          text: "Выберите один вариант с очень длинным словом",
          options: [
            "Обычный вариант",
            "Гипопаратиреоидизм",
            LONG_WORD,
            "Ещё один вариант",
            "Пятый вариант",
          ],
          correct: 1,
        },
        {
          type: "choice",
          text: "Короткий вопрос с четырьмя вариантами?",
          options: ["Альфа", "Бета", "Гамма", "Дельта"],
          correct: 0,
        },
        {
          type: "multi",
          text: "Выберите все верные утверждения о клеточной мембране",
          options: [
            "Состоит из липидов и белков",
            "Жёсткая целлюлозная стенка",
            "Регулирует поступление веществ",
            "Не пропускает воду",
            "Содержит углеводы",
          ],
          correct: [0, 2],
          notes: "Два верных варианта.",
        },
        {
          type: "text",
          text: "Как называется процесс деления клетки, при котором число хромосом уменьшается вдвое?",
          answer:
            "Мейоз — редукционное деление: из одной диплоидной клетки образуются гаплоидные, поэтому число хромосом уменьшается вдвое.",
          notes: "Примите «редукционное деление» как синоним.",
        },
      ],
    },
    {
      name: "Короткая тема",
      questions: [
        { type: "text", text: "Столица Франции?", answer: "Париж" },
        { type: "text", text: "Столица Японии?", answer: "Токио" },
        { type: "text", text: "Столица Италии?", answer: "Рим" },
      ],
    },
  ],
};
const NAMES = [
  "Альфа",
  "Бета",
  "Гамма",
  "Дельта",
  "Эпсилон",
  "Дзета",
  "Эта",
  "Тета",
  "Йота",
  "Каппа",
  "Лямбда",
  "Очень длинное название команды",
];
const SIZES = [
  { width: 960, height: 540 },
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
];

async function seedQuiz(page: Page, overrides: Record<string, unknown> = {}): Promise<void> {
  await page.goto("/");
  await page.getByTestId("quiz-select").waitFor();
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
        store.put({ kind: "text", text: JSON.stringify(settings) }, "settings.json");
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("error", () => reject(tx.error));
      });
      db.close();
    },
    {
      quiz: QUIZ,
      settings: { ...JSON.parse(MANUAL_SETTINGS), lastQuizId: QUIZ_ID, ...overrides },
      id: QUIZ_ID,
    },
  );
  await page.reload();
  await page.getByTestId("quiz-select").waitFor();
  await page.getByTestId("quiz-select").selectOption(QUIZ_ID);
}

async function startSeeded(page: Page, teams = NAMES.slice(0, 2)): Promise<void> {
  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").waitFor();
  for (const [index, name] of teams.entries()) {
    await page.getByTestId(`team-name-${index}`).fill(name);
  }
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
}

async function expectQuestionFits(
  viewer: Page,
  expectedOptions: number | null,
  answer: boolean,
): Promise<void> {
  const geometry = await viewer.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>(".viewer .option-card")];
    const last = cards.at(-1);
    const answerPanel = document.querySelector<HTMLElement>(".viewer .answer-panel");
    const boxes = [...cards, ...(answerPanel ? [answerPanel] : [])];
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      overflowY: document.documentElement.scrollHeight - window.innerHeight,
      lastBottom: last?.getBoundingClientRect().bottom ?? 0,
      lastTop: last?.getBoundingClientRect().top ?? 0,
      answerBottom: answerPanel?.getBoundingClientRect().bottom ?? 0,
      answerTop: answerPanel?.getBoundingClientRect().top ?? 0,
      clipped: boxes.filter((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.width < 1 || rect.height < 1 || rect.left < -1 || rect.right > window.innerWidth + 1
        );
      }).length,
      tiny: boxes.some((element) => Number.parseFloat(getComputedStyle(element).fontSize) < 11),
    };
  });
  expect(geometry.overflowX).toBeLessThanOrEqual(1);
  expect(geometry.clipped).toBe(0);
  expect(geometry.tiny).toBe(false);
  if (expectedOptions !== null) {
    await expect(viewer.locator(".viewer .option-card")).toHaveCount(expectedOptions);
    expect(geometry.lastTop).toBeGreaterThanOrEqual(0);
    expect(geometry.lastBottom).toBeLessThanOrEqual(geometry.height + 1);
  }
  if (answer) {
    await expect(viewer.getByTestId("viewer-answer")).toBeVisible();
    expect(geometry.answerTop).toBeGreaterThanOrEqual(0);
    expect(geometry.answerBottom).toBeLessThanOrEqual(geometry.height + 1);
  } else {
    await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);
  }
  // Short phone answers still fit without page scroll; fail loudly if a font change overflows.
  expect(geometry.overflowY).toBeLessThanOrEqual(1);
}

for (const locale of ["ru-RU", "en-US"] as const) {
  test.describe(`projector compactness ${locale}`, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });

    test("long 4/5/6-option and text questions fit every target viewport before and after reveal", async ({
      page,
      context,
    }) => {
      await seedQuiz(page, { language: locale === "ru-RU" ? "ru" : "en" });
      await startSeeded(page);
      await page.getByTestId("tile-0-0").click();
      await expect(page.getByTestId("question-stage")).toBeVisible();

      const [viewer] = await Promise.all([
        context.waitForEvent("page"),
        page.getByRole("button", { name: locale === "ru-RU" ? "Проектор" : "Projector" }).click(),
      ]);
      await viewer.waitForLoadState();
      await expect(viewer.getByTestId("viewer-question")).toBeVisible();

      const cases = [
        {
          row: 0,
          options: 6,
          reveal: async () => {
            await page.getByTestId("option-0").click();
          },
        },
        {
          row: 1,
          options: 5,
          reveal: async () => {
            await page.getByTestId("option-0").click();
          },
        },
        {
          row: 2,
          options: 4,
          reveal: async () => {
            await page.getByTestId("option-0").click();
          },
        },
        {
          row: 3,
          options: 5,
          reveal: async () => {
            await page.getByTestId("option-0").click();
            await page.getByTestId("option-2").click();
            await page.getByTestId("reveal-answer").click();
          },
        },
        {
          row: 4,
          options: null,
          reveal: async () => {
            await page.getByTestId("reveal-answer").click();
          },
        },
      ];
      for (const item of cases) {
        if (item.row > 0) {
          await page.getByTestId(`tile-0-${item.row}`).click();
          await expect(page.getByTestId("host-cockpit")).toBeVisible();
        }
        await expect(viewer.locator(".viewer .option-card")).toHaveCount(item.options ?? 0);
        for (const size of SIZES) {
          await viewer.setViewportSize(size);
          await expectQuestionFits(viewer, item.options, false);
        }
        await item.reveal();
        if (item.options === null) {
          await expect(viewer.getByTestId("viewer-answer")).toBeVisible();
        } else if (item.row === 3) {
          await expect(viewer.getByTestId("viewer-option-verdict-0")).toBeVisible();
          await expect(viewer.getByTestId("viewer-option-verdict-2")).toBeVisible();
        } else {
          await expect(viewer.locator(".viewer .option-card.is-correct")).toHaveCount(1);
        }
        for (const size of SIZES) {
          await viewer.setViewportSize(size);
          await expectQuestionFits(viewer, item.options, item.options === null);
        }
        await page.getByTestId("verdict-correct").click();
        await expect(viewer.getByTestId("verdict-screen")).toBeVisible();
        await page
          .getByTestId("verdict-bar")
          .getByRole("button", { name: locale === "ru-RU" ? "Дальше" : "Next" })
          .click();
        await expect(page.getByTestId("board-grid")).toBeVisible();
      }
    });
  });
}

test("projector board keeps readable min-height tiles and axe-clean tile labels at 320/390/desktop", async ({
  page,
  context,
}) => {
  await seedQuiz(page, { language: "ru", teamCount: 12 });
  await startSeeded(page, NAMES);
  // Mark one tile answered while the host is on its single-screen stage.
  await page.getByTestId("tile-0-0").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
  await page.getByTestId("option-0").click();
  await expect(page.getByTestId("verdict-correct")).toBeVisible();
  await page.getByTestId("verdict-correct").click();
  await page.getByRole("button", { name: "Дальше" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  const answeredTile = viewer.locator(".board-tile.is-answered").first();
  await expect(answeredTile).toHaveAttribute("role", "img");
  await expect(answeredTile).toHaveAttribute("aria-label", /отвечен/);
  const unanswered = viewer.locator(".board-tile:not(.is-answered):not(.is-empty)").first();
  await expect(unanswered).toHaveAttribute("aria-label", /вопрос за/);

  for (const size of [
    { width: 320, height: 640 },
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ]) {
    await viewer.setViewportSize(size);
    await settled(viewer);
    const board = await viewer.evaluate(() => {
      const tiles = [...document.querySelectorAll<HTMLElement>(".board-tile:not(.is-empty)")];
      const values = [...document.querySelectorAll<HTMLElement>(".viewer .board-value")];
      const checks = [...document.querySelectorAll<HTMLElement>(".board-done svg")];
      return {
        minTileHeight: Math.min(...tiles.map((tile) => tile.getBoundingClientRect().height)),
        minValueFont: Math.min(
          ...values.map((value) => Number.parseFloat(getComputedStyle(value).fontSize)),
        ),
        checkHeight: Math.min(...checks.map((check) => check.getBoundingClientRect().height)),
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(board.overflowX, `${size.width}x${size.height}`).toBeLessThanOrEqual(1);
    expect(board.minTileHeight, `${size.width}x${size.height}`).toBeGreaterThanOrEqual(44);
    expect(board.minValueFont, `${size.width}x${size.height}`).toBeGreaterThanOrEqual(11);
    expect(board.checkHeight, `${size.width}x${size.height}`).toBeGreaterThanOrEqual(12);
    const axe = await new AxeBuilder({ page: viewer }).withTags(AXE_TAGS).analyze();
    expect(axe.violations).toEqual([]);
  }

  // Dense scoreboard names and score-dialog names keep a full-name tooltip and wrap to two lines.
  await viewer.setViewportSize({ width: 1280, height: 720 });
  const longName = NAMES.at(-1) ?? "";
  await expect(viewer.locator(".scoreboard-name").last()).toHaveAttribute("title", longName);
  await page.getByRole("button", { name: "Изменить счёт" }).click();
  const dialogName = page.locator(".score-edit-name").last();
  await expect(dialogName).toHaveAttribute("title", longName);
  await expect(dialogName).toHaveCSS("-webkit-line-clamp", "2");
  await page.getByRole("button", { name: "Готово" }).click();
});
