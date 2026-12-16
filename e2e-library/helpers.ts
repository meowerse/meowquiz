import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

export const IMAGE = "fixtures/pixel.png";
export const ORIGIN = `http://127.0.0.1:${process.env["MQ_LIBRARY_PORT"] ?? "4181"}`;

/** Fails the journey on uncaught page errors; the expected 401 probe of a signed-out session is fine. */
export function watchErrors(page: Page, problems: string[]): void {
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
}

export async function as(page: Page, sub: string): Promise<void> {
  await page.request.get(`/__e2e/as?sub=${sub}`);
}

/** Signs in through the real BFF flow against the fake Auth (the issuer redirect is answered in-process). */
export async function signIn(page: Page, sub: string): Promise<void> {
  await as(page, sub);
  await page.goto(process.env["VITE_MQ_OPEN"] === "1" ? "/" : "/?preview=1");
  await page.getByTestId("library-signin").click();
  await expect(page.getByTestId("quiz-location")).toBeVisible();
}

export async function cloudView(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByTestId("space-cloud").click();
  await expect(page.getByTestId("quiz-select")).toHaveAttribute("data-source", "cloud");
}

export async function deviceView(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByTestId("space-device").click();
  await expect(page.getByTestId("quiz-select")).toHaveAttribute("data-source", "device");
}

/** Menu titles without the "draft" suffix the menu adds to not-yet-playable sets. */
export const titles = async (page: Page): Promise<string[]> =>
  (await page.getByTestId("quiz-select").locator("option:not([data-other])").allTextContents()).map(
    (t) => t.replace(/ · черновик$/, ""),
  );

/** New quiz in the current space through the real editor. `image` adds the fixture to question 1. */
export async function createQuiz(
  page: Page,
  title: string,
  question: string,
  image = false,
): Promise<void> {
  const hasSelection = Boolean(await page.getByTestId("quiz-select").inputValue());
  await page.getByTestId("open-editor").click();
  if (hasSelection) await expect(page.getByTestId("editor-title")).toBeVisible();
  await page.getByTestId("editor-new").click();
  await page.getByTestId("editor-title").fill(title);
  await page.getByTestId("editor-question-1").fill(question);
  await page.getByTestId("editor-answer-1").fill("ответ");
  if (image) {
    await page
      .locator(".editor-question")
      .nth(1)
      .getByRole("button", { name: "Добавить изображение" })
      .click();
    await page.getByTestId("question-image-input").setInputFiles(IMAGE);
    await expect(page.getByText("Изображение добавлено", { exact: true })).toBeVisible();
  }
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await page.getByRole("button", { name: "Меню" }).click();
  await expect(page.getByTestId("quiz-select")).toBeVisible();
}

/** Opens the editor on the quiz whose title contains `title` and replaces question 1; saves. */
export async function editQuiz(page: Page, title: string, question: string): Promise<void> {
  await page.getByTestId("open-editor").click();
  // The editor opens its first quiz on mount, and a list click re-opens even the active quiz. An
  // open that lands after the fill replaces the typed text, so: wait for the mount open, click
  // only to switch, and wait until the target is the active one.
  const list = page.getByTestId("editor-list");
  await expect(list.locator(".quiz-list-item.is-active")).toHaveCount(1);
  const item = list.locator(".quiz-list-item").filter({ hasText: title }).first();
  if (!/\bis-active\b/.test((await item.getAttribute("class")) ?? "")) await item.click();
  await expect(item).toHaveClass(/\bis-active\b/);
  await expect(page.getByTestId("editor-title")).toHaveValue(new RegExp(title));
  await page.getByTestId("editor-question-1").fill(question);
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await expect(page.getByTestId("editor-question-1")).toHaveValue(question); // the save kept the edit
  await page.getByRole("button", { name: "Меню" }).click();
  await expect(page.getByTestId("quiz-select")).toBeVisible();
}

export async function openPanel(page: Page): Promise<void> {
  await page.getByTestId("library-open").click();
  await expect(page.getByTestId("library-panel")).toBeVisible();
}

export async function closePanel(page: Page): Promise<void> {
  await page.getByTestId("library-panel").getByRole("button", { name: "Закрыть" }).click();
  await expect(page.getByTestId("library-panel")).toBeHidden();
}

/** Runs one sync now through the panel button, then closes the panel. */
export async function syncNow(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByTestId("library-panel").getByRole("button", { name: "Синхронизировать" }).click();
  await expect(page.getByTestId("library-status")).toHaveText("Всё синхронизировано");
  await closePanel(page);
}

export async function serverLog(page: Page, reset = false): Promise<string[]> {
  return (await (
    await page.request.get(`/__e2e/log${reset ? "?reset=1" : ""}`)
  ).json()) as string[];
}

export async function serverState(page: Page): Promise<Record<string, { n: number } | number>> {
  return (await (await page.request.get("/__e2e/state")).json()) as Record<
    string,
    { n: number } | number
  >;
}

/** No JWT or refresh token in anything page script can read: localStorage, sessionStorage, IndexedDB. */
export async function noTokensInStorage(page: Page): Promise<void> {
  const leaked = await page.evaluate(async () => {
    const hay: string[] = [
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
    ];
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const info of dbs) {
      if (!info.name) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(info.name as string);
        open.addEventListener("success", () => resolve(open.result));
        open.addEventListener("error", () => reject(open.error));
      });
      for (const name of db.objectStoreNames) {
        const rows = await new Promise<unknown[]>((resolve) => {
          const get = db.transaction(name).objectStore(name).getAll();
          get.addEventListener("success", () => resolve(get.result));
        });
        for (const row of rows) {
          const r = row as { kind?: string; text?: string };
          if (r?.kind === "text" && typeof r.text === "string") hay.push(r.text);
        }
      }
      db.close();
    }
    return hay.some((h) => /eyJ[A-Za-z0-9_-]{10,}|rt_\d/.test(h));
  });
  expect(leaked).toBe(false);
}

export async function newProfile(
  browser: Browser,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: ORIGIN,
    locale: "ru-RU",
    reducedMotion: "reduce",
  });
  return { context, page: await context.newPage() };
}
