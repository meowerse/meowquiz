import type { Page } from "@playwright/test";
import { expect, openMenu, openSettings, savedText, startGame, test } from "./fixtures";

const path = (page: Page): string => new URL(page.url()).pathname;
const layers = (page: Page): Promise<number> =>
  page.evaluate(() => (history.state as { layers: number } | null)?.layers ?? 0);
const settings = (page: Page) => page.getByRole("dialog", { name: "Настройки" });
const leave = (page: Page) => page.getByRole("dialog", { name: "Выйти из игры?" });

/** The saved game without its stamps (they move on every write). */
const gameState = async (page: Page): Promise<string> =>
  (await savedText(page)).replace(/,"(savedAt|updatedAt)":\d+/g, "");

test.describe("modal Back", () => {
  test("Back closes Settings only; Esc leaves no stray history entry", async ({ page }) => {
    await openMenu(page);
    await openSettings(page);
    expect(await layers(page)).toBe(1);
    await page.goBack();
    await expect(settings(page)).toBeHidden();
    expect(path(page)).toBe("/");
    expect(await layers(page)).toBe(0);
    await openSettings(page);
    await page.keyboard.press("Escape");
    await expect(settings(page)).toBeHidden();
    await expect.poll(() => layers(page)).toBe(0);
    await expect(page.getByTestId("start-game")).toBeVisible();
  });

  test("Back with two dialogs open closes the topmost, then the next", async ({ page }) => {
    await openMenu(page);
    await openSettings(page);
    await page.keyboard.press("?");
    const keys = page.getByRole("dialog", { name: "Горячие клавиши" });
    await expect(keys).toBeVisible();
    await page.goBack();
    await expect(keys).toBeHidden();
    await expect(settings(page)).toBeVisible();
    await page.goBack();
    await expect(settings(page)).toBeHidden();
  });

  test("Forward after Back never reopens a closed dialog", async ({ page }) => {
    await openMenu(page);
    await openSettings(page);
    await page.goBack();
    await page.goForward();
    await expect(settings(page)).toBeHidden();
    await expect.poll(() => layers(page)).toBe(0);
  });
});

test("a locked dialog says why it ignored Esc, in a live region (the shake is invisible when reduced)", async ({
  page,
}) => {
  await openMenu(page);
  await openSettings(page, "data");
  // Same task as the click: the backup is still running when Esc arrives.
  const hint = await page.evaluate(async () => {
    const button = document.querySelector<HTMLButtonElement>("[data-testid=export-backup]");
    const dialog = button?.closest("dialog");
    button?.click();
    await Promise.resolve(); // React commits the busy state in a microtask
    dialog?.dispatchEvent(new Event("cancel", { cancelable: true }));
    await Promise.resolve();
    const line = document.querySelector(".dialog-locked");
    return { text: line?.textContent ?? "", live: line?.getAttribute("aria-live") ?? "" };
  });
  expect(hint).toEqual({ text: "Сохраняем резервную копию. Подождите.", live: "polite" });
  await expect(settings(page)).toBeVisible();
});

test.describe("pages", () => {
  test("setup, editor and Back/Forward follow the URL", async ({ page }) => {
    await openMenu(page);
    await page.getByTestId("start-game").click();
    await expect(page.getByTestId("start-quiz")).toBeVisible();
    expect(path(page)).toBe("/setup");
    await page.goBack();
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");
    await page.goForward();
    // A setup without its pending quiz is stale: home, never a blank page.
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");

    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    expect(path(page)).toMatch(/^\/editor\/[0-9a-z]+$/);
    expect(path(page)).not.toContain("%");
    await page.goBack();
    await expect(page.getByTestId("start-game")).toBeVisible();
    await page.goForward();
    await expect(page.getByTestId("editor-title")).toBeVisible();
  });

  test("reload restores each route sensibly", async ({ page }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    // Unknown editor ref: the list, with a notice.
    await page.goto("/editor/zzzzzz");
    await expect(page.getByTestId("editor-list")).toBeVisible();
    await expect(page.getByText("Такой викторины нет")).toBeVisible();
    expect(path(page)).toBe("/library");
    // Setup and play have no state to restore without a game.
    await page.goto("/setup");
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");
    await page.goto("/play");
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");
  });

  test("typing during a slow save is never lost, even when Back follows at once", async ({
    page,
  }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    const title = page.getByTestId("editor-title");
    await title.fill("Первый");
    // Hold only the first quiz write's completion until the next edit has landed.
    // Reads and the next explicitly requested save must run at their normal speed.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        const request = put.call(this, value, key);
        if (this.name === "files" && typeof key === "string" && key.startsWith("quizzes/")) {
          IDBObjectStore.prototype.put = put;
          this.transaction.addEventListener(
            "complete",
            (event) => {
              event.stopImmediatePropagation();
              const tx = this.transaction;
              Object.assign(window, {
                releaseQuizSave: () => tx.dispatchEvent(new Event("complete")),
              });
            },
            { once: true },
          );
        }
        return request;
      };
    });
    await page.getByTestId("editor-save").click();
    await page.waitForFunction(() => "releaseQuizSave" in window);
    await title.fill("Первый и ещё");
    await page.evaluate(() =>
      (window as unknown as { releaseQuizSave: () => void }).releaseQuizSave(),
    );
    await expect(page.getByText("Набор сохранён")).toBeVisible();
    // The finished save did not overwrite the newer text, and it is still unsaved work.
    await expect(title).toHaveValue("Первый и ещё");
    await page.goBack();
    await expect(page.getByTestId("editor-leave-cancel")).toBeFocused();
    await page.getByTestId("editor-leave-save").click();
    await expect(page.getByTestId("start-game")).toBeVisible();
    await expect(
      page.getByTestId("quiz-select").locator("option", { hasText: /^Первый и ещё$/ }),
    ).toHaveCount(1);
  });

  test("in-app Back from a deep-linked quiz closes it: the library, nothing open", async ({
    page,
  }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    const deep = path(page);
    // A fresh tab at /editor/<ref> is its first entry (one host tab at a time: close the old one).
    const context = page.context();
    await page.close();
    const tab = await context.newPage();
    await tab.goto(deep);
    await expect(tab.getByTestId("editor-title")).toBeVisible();
    await tab.getByRole("button", { name: "Меню" }).click();
    await expect(tab.getByTestId("editor-list")).toBeVisible();
    expect(path(tab)).toBe("/library");
    await expect(tab.getByTestId("editor-title")).toBeHidden();
  });

  test("a recovery draft survives Cancel and Escape but Discard leaves the original untouched", async ({
    page,
  }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    const title = page.getByTestId("editor-title");
    const original = await title.inputValue();
    const question = page.getByTestId("editor-question-0");
    const originalQuestion = await question.inputValue();
    const cancel = page.getByTestId("editor-leave-cancel");
    const menu = page.getByRole("button", { name: "Меню", exact: true });
    await title.fill("Не сохранять");
    await question.fill("Оставить только в черновике");
    await expect(page.getByTestId("editor-draft-status")).toHaveText("Черновик на устройстве");
    await page.goBack();
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(cancel).toBeHidden();
    await expect(title).toHaveValue("Не сохранять");
    await menu.click();
    await cancel.click();
    await expect(cancel).toBeHidden();
    await expect(question).toHaveValue("Оставить только в черновике");
    await menu.click();
    await page.getByTestId("editor-leave-discard").click();
    await expect(page.getByTestId("start-game")).toBeEnabled();
    await page.reload();
    await page.getByTestId("open-editor").click();
    await expect(title).toHaveValue(original);
    await expect(question).toHaveValue(originalQuestion);
    await expect(page.getByTestId("editor-list").getByRole("button")).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "Восстановить черновик?" })).toHaveCount(0);
  });

  test("Back from a dirty editor waits for explicit Save before returning", async ({ page }) => {
    await openMenu(page);
    await page.getByTestId("open-editor").click();
    await page.getByTestId("editor-title").fill("Сохранено через Назад");
    await page.goBack();
    await expect(page.getByTestId("editor-leave-cancel")).toBeFocused();
    await page.getByTestId("editor-leave-save").click();
    await expect(page.getByTestId("start-game")).toBeVisible();
    await expect(
      page.getByTestId("quiz-select").locator("option", { hasText: "Сохранено через Назад" }),
    ).toHaveCount(1);
  });
});

test.describe("running game", () => {
  test("Back asks, keeps the game untouched, and Save and leave resumes later", async ({
    page,
  }) => {
    await startGame(page);
    expect(path(page)).toBe("/play");
    await expect.poll(() => savedText(page)).toContain('"open":{');
    const before = await gameState(page);
    await page.goBack();
    await expect(leave(page)).toBeVisible();
    await expect(leave(page)).toContainText("Ваш прогресс сохранён");
    expect(path(page)).toBe("/play");
    await leave(page).getByRole("button", { name: "Продолжить игру" }).click();
    await expect(leave(page)).toBeHidden();
    await expect(page.getByTestId("question-stage")).toBeVisible();
    expect(path(page)).toBe("/play");
    expect(await gameState(page)).toBe(before);

    // Game actions keep the one /play entry; Back still asks.
    await page.getByTestId("reveal-answer").click();
    expect(path(page)).toBe("/play");
    await page.goBack();
    await expect(leave(page)).toBeVisible();
    await leave(page).getByRole("button", { name: "Сохранить и выйти" }).click();
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");
    await expect(page.getByTestId("resume-game")).toBeVisible();

    // Forward never re-enters a game by itself.
    await page.goForward();
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");
    await page.getByTestId("resume-game").click();
    await expect(page.getByTestId("question-stage")).toBeVisible();
  });

  test("reload on /play restores the saved game", async ({ page }) => {
    await startGame(page);
    await page.getByTestId("reveal-answer").click();
    await expect.poll(() => savedText(page)).toContain('"reveal":true');
    await page.reload();
    await expect(page.getByTestId("question-stage")).toBeVisible();
    expect(path(page)).toBe("/play");
    const before = await gameState(page);
    await page.goBack();
    await expect(leave(page)).toBeVisible();
    await leave(page).getByRole("button", { name: "Продолжить игру" }).click();
    await expect(page.getByTestId("question-stage")).toBeVisible();
    expect(await gameState(page)).toBe(before);
    await page.goBack();
    await expect(leave(page)).toBeVisible();
    await leave(page).getByRole("button", { name: "Сохранить и выйти" }).click();
    await expect(page.getByTestId("resume-game")).toBeVisible();
  });

  test("Back from a restored /play in a fresh tab asks before leaving", async ({
    page,
    context,
  }) => {
    await startGame(page);
    await expect.poll(() => savedText(page)).toContain('"open":{');
    await page.close();
    const tab = await context.newPage();
    await tab.goto("/play");
    await expect(tab.getByTestId("question-stage")).toBeVisible();
    await tab.reload();
    await expect(tab.getByTestId("question-stage")).toBeVisible();
    const before = await gameState(tab);
    await tab.goBack();
    await expect(leave(tab)).toBeVisible();
    await leave(tab).getByRole("button", { name: "Продолжить игру" }).click();
    expect(await gameState(tab)).toBe(before);
    await tab.goBack();
    await expect(leave(tab)).toBeVisible();
    await leave(tab).getByRole("button", { name: "Сохранить и выйти" }).click();
    await expect(tab.getByTestId("resume-game")).toBeVisible();
  });

  test("the in-app menu button and browser Back leave to the same place", async ({ page }) => {
    await startGame(page);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await page.getByRole("button", { name: "Меню" }).click();
    await page.getByRole("button", { name: "Сохранить и выйти" }).click();
    await expect(page.getByTestId("start-game")).toBeVisible();
    expect(path(page)).toBe("/");
    await expect(page.getByTestId("resume-game")).toBeVisible();
  });

  test("the audience screen never receives a change from browser Back", async ({
    page,
    context,
  }) => {
    await startGame(page);
    const viewer = await context.newPage();
    await viewer.goto("/viewer");
    await expect(viewer.getByTestId("viewer-question")).toBeVisible();
    const shown = await viewer.getByTestId("viewer-root").innerText();
    await page.goBack();
    await expect(leave(page)).toBeVisible();
    await expect(viewer.getByTestId("viewer-question")).toBeVisible();
    expect(await viewer.getByTestId("viewer-root").innerText()).toBe(shown);
    await leave(page).getByRole("button", { name: "Продолжить игру" }).click();
    await page.goBack();
    await page.goForward();
    await expect(viewer.getByTestId("viewer-question")).toBeVisible();
    expect(await viewer.getByTestId("viewer-root").innerText()).toBe(shown);
    expect(new URL(viewer.url()).pathname).toBe("/viewer");
  });
});

test.describe("hosting", () => {
  test("app routes serve the shell; API, OAuth callbacks and missing assets still 404", async ({
    request,
  }) => {
    for (const route of ["/library", "/setup", "/play", "/editor/abc12"]) {
      const response = await request.get(route);
      expect(response.status(), route).toBe(200);
      expect(await response.text()).toContain('id="root"');
    }
    for (const missing of [
      "/api/auth/callback",
      "/api/rooms",
      "/assets/missing.js",
      "/editor",
      "/library.js",
    ]) {
      expect((await request.get(missing)).status(), missing).toBe(404);
    }
  });
});
