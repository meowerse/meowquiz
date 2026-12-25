import { expect, test } from "@playwright/test";
import { cloudView, createQuiz, serverLog, signIn, watchErrors } from "./helpers";

test("an account quiz blocks look media with a reason and still takes colours", async ({
  page,
}) => {
  const problems: string[] = [];
  watchErrors(page, problems);
  await page.goto("/");
  await signIn(page, "look");
  await serverLog(page, true);
  await cloudView(page);
  await createQuiz(page, "Цвета", "Вопрос");

  const look = page.getByTestId("quiz-look");
  await look.locator("> summary").click();
  await page.getByTestId("look-own").click();
  await expect(look.getByText("Фон остаётся на этом устройстве", { exact: false })).toBeVisible();
  await expect(look.getByRole("button", { name: "Загрузить" })).toHaveCount(0);
  await page.getByTestId("look-mode").getByRole("button", { name: "Светлая" }).click();
  await page.getByTestId("editor-save").click();
  await expect(page.getByTestId("editor-draft-status")).not.toHaveText("Не удалось сохранить");
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  expect(problems).toEqual([]);
});
