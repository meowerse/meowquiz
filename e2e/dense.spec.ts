import { expect, test } from "./fixtures";

const DENSE_ID = "q00000000000000000000000000000001";
const DENSE = {
  schema: 2,
  title: "10x10",
  version: "1.0.0",
  themes: Array.from({ length: 10 }, (_, theme) => ({
    name: `Тема ${theme + 1}`,
    questions: Array.from({ length: 10 }, () => ({
      type: "text",
      text: "Плотный вопрос?",
      answer: "Да",
    })),
  })),
};

test("a 10x10 board fits 960x540 without clipping", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto("/");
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
    { quiz: DENSE, id: DENSE_ID },
  );

  await page.reload();
  await page.getByTestId("quiz-select").selectOption(DENSE_ID);
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();

  await expect(page.getByTestId("board-grid")).toHaveAttribute("data-columns", "10");
  await expect(page.locator(".board-tile:not(.is-empty)")).toHaveCount(100);
  const fits = await page.evaluate(
    () =>
      document.documentElement.scrollWidth <= window.innerWidth + 1 &&
      document.documentElement.scrollHeight <= window.innerHeight + 1,
  );
  expect(fits).toBe(true);

  await page.setViewportSize({ width: 1920, height: 1080 });
  const fitsLarge = await page.evaluate(
    () =>
      document.documentElement.scrollWidth <= window.innerWidth + 1 &&
      document.documentElement.scrollHeight <= window.innerHeight + 1,
  );
  expect(fitsLarge).toBe(true);
});

test("a quiz exports and re-imports as .justquiz", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  const originalRef = new URL(page.url()).pathname;

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Экспортировать .justquiz" }).click();
  const download = await downloadPromise;
  const saved = testInfo.outputPath("demo.justquiz");
  await download.saveAs(saved);
  expect(download.suggestedFilename()).toBe("Демо-набор.justquiz");

  await page.getByTestId("bundle-input").setInputFiles(saved);
  await expect(page.getByText("Импортирован «Демо-набор»")).toBeVisible();
  await expect(page.getByTestId("editor-title")).toHaveValue("Демо-набор");
  const importedRef = new URL(page.url()).pathname;
  expect(importedRef).toMatch(/^\/editor\/q[0-9a-f]{32}$/);
  expect(importedRef).not.toBe(originalRef);
  const items = page.getByTestId("editor-list").getByRole("button");
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: "Демо-набор" })).toHaveCount(2);
});

test("team setup advances with Enter and submits on the last row", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("start-game").click();
  await page.getByTestId("team-name-0").fill("Альфа");
  await page.getByTestId("team-name-0").press("Enter");
  await expect(page.getByTestId("team-name-1")).toBeFocused();
  await page.getByTestId("team-name-1").fill("Бета");
  await page.getByTestId("team-name-1").press("Enter");
  await expect(page.getByTestId("board-grid")).toBeVisible();
});
