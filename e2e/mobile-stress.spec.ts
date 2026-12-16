import { mkdirSync } from "node:fs";
import { expectTouchClean, test, type Page } from "./fixtures";

const WORD = "Сверхдлинноеслово".repeat(6);
const STRESS_ID = "q00000000000000000000000000000001";
const LONG = `Очень длинный вопрос ${WORD} про всё на свете, ${"который не помещается в одну строку ".repeat(6)}?`;
const STRESS = {
  schema: 2,
  title: `Набор с очень длинным названием ${WORD}`,
  version: "1.0.0",
  themes: Array.from({ length: 6 }, (_unused, theme) => ({
    name: theme === 0 ? `Тема ${WORD}` : `Длинная тема номер ${theme + 1}`,
    questions: Array.from({ length: 5 }, (_unused2, q) =>
      q % 2 === 0
        ? { type: "text", text: LONG, answer: `Ответ ${WORD} ${"и ещё слова ".repeat(8)}` }
        : {
            type: "choice",
            text: LONG,
            options: [WORD, "Короткий", `${"Длинный вариант ".repeat(6)}`, "Ещё"],
            correct: 2,
          },
    ),
  })),
};
const TEAMS = ["Невероятно Длинное Название Команды 1", WORD, "Три", "Четыре", "Пять"];
const SIZES = [
  { width: 320, height: 640 },
  { width: 360, height: 740 },
  { width: 390, height: 844 },
  { width: 844, height: 390 },
];
const shots = process.env["MQ_SHOTS"];

async function seed(page: Page): Promise<void> {
  await page.goto("/");
  // The app creates the stores on first load; seeding before the library renders races its upgrade.
  await page.getByTestId("quiz-select").waitFor();
  await page.evaluate(
    async ({ quiz, id }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("meowquiz");
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("files", "readwrite");
        tx.objectStore("files").put(
          { kind: "text", text: JSON.stringify(quiz) },
          `quizzes/${id}.json`,
        );
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("error", () => reject(tx.error));
      });
    },
    { quiz: STRESS, id: STRESS_ID },
  );
  await page.reload();
}

async function snap(page: Page, name: string): Promise<void> {
  if (shots) {
    mkdirSync(shots, { recursive: true });
    const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
    await page.screenshot({ path: `${shots}/${name}-${width}x${height}.png` });
  }
  await expectTouchClean(page);
}

for (const size of SIZES) {
  test(`long titles, long answers and five teams at ${size.width}x${size.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await seed(page);
    await page.getByTestId("quiz-select").selectOption(STRESS_ID);
    for (let extra = 0; extra < 3; extra += 1) {
      await page.getByRole("button", { name: "Увеличить: Команды" }).click();
    }
    await snap(page, "menu");
    await page.getByTestId("start-game").click();
    for (const [index, name] of TEAMS.entries()) {
      await page.getByTestId(`team-name-${index}`).fill(name);
    }
    await snap(page, "teams");
    await page.getByTestId("start-quiz").click();
    await snap(page, "board");

    await page.getByTestId("tile-0-0").click();
    await snap(page, "question-text");
    await page.getByTestId("reveal-answer").click();
    await snap(page, "answer-text");
    await page.getByTestId("verdict-correct").click();
    await snap(page, "verdict");
    await page.getByRole("button", { name: "Дальше" }).click();

    await page.getByTestId("tile-0-1").click();
    await snap(page, "question-choice");
    // Orientation change mid-question keeps the screen usable.
    await page.setViewportSize({ width: size.height, height: size.width });
    await expectTouchClean(page);
    await page.setViewportSize(size);
    await page.getByTestId("option-2").click();
    await snap(page, "choice-picked");
    await page.getByTestId("verdict-correct").click();
    await page.getByRole("button", { name: "Дальше" }).click();

    await page.getByTestId("presenter-toggle").click();
    await snap(page, "board-presenter");
  });
}
