import { expect, test } from "@playwright/test";
import { contentHash } from "../src/core/content-hash";
import {
  as,
  cloudView,
  newProfile,
  openPanel,
  ORIGIN,
  signIn,
  syncNow,
  titles,
  watchErrors,
} from "./helpers";

test("publish unlisted, list, preview, download, play anonymously, report and copy privately", async ({
  browser,
}) => {
  const owner = await newProfile(browser);
  const guest = await newProfile(browser);
  const reader = await newProfile(browser);
  const mod = await newProfile(browser);
  const problems: string[] = [];
  for (const { page } of [owner, guest, reader, mod]) watchErrors(page, problems);
  try {
    const page = owner.page;
    await signIn(page, "public-owner");
    const title = "Орбита";
    const doc = {
      schema: 2,
      title,
      version: "1",
      themes: [
        {
          name: "Космос",
          questions: [
            {
              type: "text",
              text: "QUESTION_MARKER",
              answer: "ANSWER_MARKER",
              notes: "PRIVATE_MARKER",
            },
          ],
        },
      ],
    };
    const uid = "q_" + "d".repeat(32);
    const api = "/api/library/v1";
    const changes = await page.request.get(api + "/changes?since=0&gen=");
    const { gen } = await changes.json();
    const stored = await page.request.put(api + "/quizzes/" + uid + "?gen=" + gen, {
      headers: { origin: ORIGIN, "x-mq-csrf": "1" },
      data: { baseRev: 0, hash: await contentHash(doc), doc },
    });
    expect(stored.ok()).toBe(true);
    await cloudView(page);
    await syncNow(page);
    await openPanel(page);
    const panel = page.getByTestId("library-panel");
    await panel.getByRole("button", { name: title, exact: true }).click();
    await panel
      .getByRole("button", { name: /Опубликовать/ })
      .first()
      .click();
    const screen = page.getByTestId("public-library");
    await expect(screen.locator('[name="visibility"]')).toHaveValue("unlisted");
    const publish = screen.locator('form button[type="submit"]');
    await expect(publish).toBeDisabled();
    await screen.getByRole("checkbox").check();
    await publish.click();
    const link = await screen.getByLabel("Ссылка на набор").inputValue();
    expect(link).toMatch(/\/discover\?p=p_[0-9a-f]{32}$/);
    const discover = guest.page;
    await discover.goto("/discover");
    const search = discover.getByRole("searchbox");
    const category = discover.locator('select[name="category"]');
    await category.selectOption({ index: 1 });
    await discover.getByRole("button", { name: "Найти" }).click();
    await category.selectOption("");
    await search.fill(title);
    const unlistedSearch = discover.waitForResponse((r) => r.url().includes("/public/v1/search?"));
    await discover.getByRole("button", { name: "Найти" }).click();
    expect((await unlistedSearch).ok()).toBe(true);
    await expect(discover.getByText(/Наборов не найдено/)).toBeVisible();
    await discover.goto(link);
    await expect(discover.getByText("Космос")).toBeVisible();
    await expect(discover.locator("body")).not.toContainText("_MARKER");
    await expect(discover.getByRole("button", { name: "Сохранить в облако" })).toHaveCount(0);
    await screen.getByText("Изменить публикацию").click();
    await screen.locator('[name="visibility"]').selectOption("public");
    const listed = page.waitForResponse(
      (r) => r.request().method() === "PATCH" && r.url().includes("/public/v1/mine/"),
    );
    await screen.getByRole("button", { name: "Сохранить изменения" }).click();
    expect((await listed).ok()).toBe(true);
    await discover.getByRole("button", { name: "Обзор", exact: true }).click();
    await search.fill(title);
    await discover.locator('[name="category"]').selectOption("general");
    await discover.getByRole("button", { name: "Найти" }).click();
    await discover
      .getByRole("article")
      .filter({ hasText: title })
      .getByRole("button", { name: "Посмотреть" })
      .click();
    const download = discover.waitForEvent("download");
    await discover.getByRole("button", { name: /Скачать/ }).click();
    expect((await download).suggestedFilename()).toMatch(/\.justquiz$/);
    const open = discover.waitForResponse((r) => r.url().endsWith("/open"));
    await discover.getByRole("button", { name: "Играть на устройстве" }).click();
    const payload = await (await open).json();
    expect(JSON.stringify(payload.doc)).not.toContain("PRIVATE_MARKER");
    await expect(discover.getByTestId("team-name-0")).toBeVisible();
    await expect(discover.locator("body")).not.toContainText("ANSWER_MARKER");
    await discover.getByTestId("team-name-0").fill("Альфа");
    await discover.getByTestId("team-name-1").fill("Бета");
    await discover.getByTestId("start-quiz").click();
    await discover.getByTestId("tile-0-0").click();
    const viewer = await guest.context.newPage();
    await viewer.goto("/viewer");
    await expect(viewer.getByTestId("viewer-question")).toContainText("QUESTION_MARKER");
    await expect(viewer.locator("body")).not.toContainText("ANSWER_MARKER");
    await discover.getByTestId("reveal-answer").click();
    await expect(viewer.getByTestId("viewer-answer")).toContainText("ANSWER_MARKER");
    await as(reader.page, "public-reader");
    await reader.page.goto(link);
    await reader.page.getByRole("article").getByRole("button", { name: /Войти/ }).click();
    await expect(reader.page).toHaveURL(link);
    await reader.page.getByText("Пожаловаться на набор").click();
    await reader.page.locator('[name="category"]').selectOption("spam");
    await reader.page.getByRole("button", { name: "Отправить" }).click();
    await expect(reader.page.getByText("Жалоба отправлена")).toBeVisible();
    await reader.page.getByRole("button", { name: "Сохранить в облако" }).click();
    await expect
      .poll(async () => {
        const result = await reader.page.request.get(api + "/changes?full=1");
        const { items } = await result.json();
        return items?.some(
          (item: { uid: string; hash: string }) => item.uid !== uid && item.hash === payload.hash,
        );
      })
      .toBe(true);
    await expect(reader.page.getByRole("button", { name: "Модерация" })).toHaveCount(0);
    await reader.page.goto("/");
    await expect(reader.page.getByTestId("quiz-select")).toHaveAttribute("data-source", "device");
    expect(await titles(reader.page)).not.toContain(title);
    await cloudView(reader.page);
    await expect.poll(() => titles(reader.page)).toContain(title);

    await signIn(mod.page, "public-mod");
    await mod.page.getByRole("button", { name: "Публичная библиотека" }).click();
    await mod.page.getByRole("button", { name: "Модерация" }).click();
    await mod.page
      .getByRole("article")
      .filter({ hasText: title })
      .getByRole("button", { name: "Рассмотреть" })
      .click();
    await expect(mod.page.locator("body")).not.toContainText("ANSWER_MARKER");
    await mod.page.getByRole("button", { name: "Открыть версию 1 с ответами" }).click();
    await expect(mod.page.locator("pre")).toContainText("ANSWER_MARKER");
    await expect(mod.page.locator("pre")).not.toContainText("PRIVATE_MARKER");
    await expect(mod.page.locator('option[value="ban_publisher"]')).toHaveCount(0);
    await mod.page.locator('[name="action"]').selectOption("dismiss");
    await mod.page.locator('[name="reason"]').selectOption("spam");
    await mod.page.getByRole("button", { name: "Подтвердить решение" }).click();
    await mod.page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Подтвердить решение" })
      .click();
    await expect(mod.page.getByText(/Отклонена/)).toBeVisible();
    await mod.page.getByRole("button", { name: "К очереди" }).click();
    await expect(mod.page.getByText("Нет обращений на рассмотрении.")).toBeVisible();
    expect(problems).toEqual([]);
  } finally {
    await Promise.all([
      owner.context.close(),
      guest.context.close(),
      reader.context.close(),
      mod.context.close(),
    ]);
  }
});
