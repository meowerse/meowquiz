import { expect, test } from "@playwright/test";
import {
  closePanel,
  cloudView,
  createQuiz,
  openPanel,
  serverLog,
  signIn,
  syncNow,
  titles,
  watchErrors,
} from "./helpers";

test("text-only cloud keeps local images, blocks media uploads and syncs text", async ({
  page,
}) => {
  test.skip(process.env["VITE_MQ_TEXT_ONLY"] !== "1", "Requires the text-only library build");
  const problems: string[] = [];
  watchErrors(page, problems);
  const creates: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/rooms")
      creates.push(request.url());
  });
  await page.goto("/");
  await signIn(page, "text-only");
  await serverLog(page, true); // isolate this journey from preceding recovery writes
  await createQuiz(page, "С картинкой", "Вопрос", true);
  await createQuiz(page, "Без картинки", "Текст");
  await openPanel(page);
  const panel = page.getByTestId("library-panel");
  const guidance = /Удалите изображения или выберите «Это устройство»/;
  await expect(panel.getByText(guidance)).toBeVisible();
  await expect(panel.getByLabel("С картинкой")).toBeDisabled();
  await panel.getByLabel("Без картинки").check();
  await page.getByTestId("library-import").click();
  await expect(page.getByText("Добавлено в облако", { exact: false })).toBeVisible();
  await closePanel(page);
  await expect.poll(() => titles(page)).toContain("С картинкой");

  await page.getByTestId("quiz-select").selectOption({ label: "С картинкой · черновик" });
  await page.getByRole("button", { name: "Устройства" }).click();
  const online = page.getByTestId("online-panel");
  await expect(online.getByText(guidance)).toBeVisible();
  await expect(online.getByTestId("connect-upload")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await cloudView(page);
  await expect.poll(() => titles(page)).toEqual(["Без картинки"]);
  await page.getByTestId("open-editor").click();
  const question = page.getByTestId("editor-question-1");
  await expect(question).toHaveValue("Текст");
  const draft = "Правка [[img:photo.png]]";
  await question.fill(draft);
  await page.getByTestId("editor-save").click();
  await expect(page.getByTestId("editor-draft-status")).toHaveText("Не удалось сохранить");
  await expect(question).toHaveValue(draft);
  await question.fill("Правка");
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await page.getByRole("button", { name: "Меню" }).click();
  await syncNow(page);
  const log = await serverLog(page);
  expect(log.filter((line) => line.startsWith("PUT /api/library/v1/quizzes/"))).toHaveLength(2);
  expect(log.filter((line) => line.includes("/media/"))).toEqual([]);
  expect(creates).toEqual([]);
  expect(problems).toEqual([]);
});
