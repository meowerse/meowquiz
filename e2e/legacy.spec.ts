import { strToU8, zipSync } from "fflate";
import { expect, openSettings, test } from "./fixtures";

// The spec deletes settings.json itself to model an install that only has the legacy file.
test.use({ manualVerdict: false });

async function seedLegacyFiles(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(async () => {
    type Entry = { kind: "text"; text: string };
    const open = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("meowquiz", 1);
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    const db = await open;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      const store = tx.objectStore("files");
      const quiz = [
        "1.0.0",
        [
          "Старая тема",
          { type: 0, text: "Старый вопрос", answer: "Старый ответ" },
          { type: 1, text: "Старый выбор", answer: ["A", "B", "C", "D"], correct: 1 },
        ],
      ];
      const settings = {
        presenter_screen: 1,
        presenter_fullscreen: true,
        team_count: 4,
        theme_mode: "light",
      };
      store.put({ kind: "text", text: JSON.stringify(quiz) } satisfies Entry, "legacy-quiz.json");
      store.put({ kind: "text", text: JSON.stringify(settings) } satisfies Entry, "settings");
      store.delete("settings.json");
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("error", () => reject(tx.error));
    });
    db.close();
  });
}

test("flat Godot saves in the data root are imported on startup", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await seedLegacyFiles(page);
  await page.reload();

  await expect(page.getByText("Импортировано из старой версии: 1")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const select = page.getByTestId("quiz-select");
  await expect(select.locator("option", { hasText: "legacy-quiz" })).toHaveCount(1);

  const keys = await page.evaluate(async () => {
    const open = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("meowquiz", 1);
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    const db = await open;
    const result = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const tx = db.transaction("files", "readonly");
      const request = tx.objectStore("files").getAllKeys();
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    db.close();
    return result.filter((key): key is string => typeof key === "string");
  });
  expect(keys).toContain("_legacy_backup/legacy-quiz.json");
  expect(keys).not.toContain("legacy-quiz.json");
  expect(keys).not.toContain("quizzes/legacy-quiz.json");
  const migratedId = await page.evaluate(async () => {
    const open = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("meowquiz", 1);
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    const db = await open;
    const text = await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction("files", "readonly");
      const request = tx.objectStore("files").get("quiz-aliases.json");
      request.addEventListener("success", () => {
        const result = request.result as { text?: string } | undefined;
        resolve(result?.text ?? null);
      });
      request.addEventListener("error", () => reject(request.error));
    });
    db.close();
    const parsed = JSON.parse(text ?? "{}") as { aliases?: Record<string, string> };
    return parsed.aliases?.["legacy-quiz"] ?? "";
  });
  expect(migratedId).toMatch(/^q[0-9a-f]{32}$/);
  expect(keys).toContain(`quizzes/${migratedId}.json`);

  // The migrated quiz is playable and keeps its choice question.
  await select.selectOption(migratedId);
  await page.getByTestId("start-game").click();
  await expect(page.getByTestId("team-name-0")).toBeVisible();

  // The legacy bookmark ref still resolves to the migrated quiz.
  const legacyRef = await page.evaluate(() => {
    let hash = 0x811c9dc5;
    const id = "legacy-quiz";
    for (let i = 0; i < id.length; i += 1) {
      hash ^= id.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
  });
  await page.goto(`/editor/${legacyRef}`);
  await expect(page.getByTestId("editor-title")).toHaveValue("legacy-quiz");
  expect(new URL(page.url()).pathname).toBe(`/editor/${migratedId}`);
});

const schema2Quiz = (title: string, question: string) =>
  JSON.stringify({
    schema: 2,
    title,
    version: "1.0.0",
    themes: [{ name: "Тема", questions: [{ type: "text", text: question, answer: "Ответ" }] }],
  });

async function putIndexedTexts(
  page: import("@playwright/test").Page,
  entries: Array<{ key: string; text: string }>,
): Promise<void> {
  await page.evaluate(async (items) => {
    const open = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("meowquiz", 1);
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    await new Promise<void>((resolve, reject) => {
      const tx = open.transaction("files", "readwrite");
      for (const item of items) {
        tx.objectStore("files").put({ kind: "text", text: item.text }, item.key);
      }
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("error", () => reject(tx.error));
    });
    open.close();
  }, entries);
}

test("a slow-save legacy migration drops the old draft slot even after flushed typing", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  const oldId = "legacy-slow-save";
  await putIndexedTexts(page, [
    { key: `quizzes/${oldId}.json`, text: schema2Quiz("Старый медленный", "Вопрос") },
  ]);
  await page.evaluate((id) => {
    const state = history.state as { idx?: number } | null;
    const idx = (state?.idx ?? 0) + 1;
    history.pushState({ mq: 1, idx, layers: 0 }, "", `/editor/${encodeURIComponent(id)}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, oldId);
  const title = page.getByTestId("editor-title");
  await expect(title).toHaveValue("Старый медленный");

  await page.evaluate((oldKey) => {
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (this: IDBObjectStore, key: IDBValidKey) {
      const request = remove.call(this, key);
      if (this.name === "files" && key === oldKey) {
        IDBObjectStore.prototype.delete = remove;
        const tx = this.transaction;
        tx.addEventListener(
          "complete",
          (event) => {
            event.stopImmediatePropagation();
            Object.assign(window, {
              releaseSlowQuizSave: () => tx.dispatchEvent(new Event("complete")),
            });
          },
          { once: true },
        );
      }
      return request;
    };
  }, `quizzes/${oldId}.json`);

  await page.getByTestId("editor-save").click();
  await page.waitForFunction(() => "releaseSlowQuizSave" in window);
  await title.fill("Новое после сброса");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const oldKey = `meowquiz:editor-draft:local:${encodeURIComponent(oldId)}`;
  expect(
    await page.evaluate((key) => {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { quiz: { title: string } }).quiz.title : null;
    }, oldKey),
  ).toBe("Новое после сброса");
  await page.evaluate(() =>
    (window as unknown as { releaseSlowQuizSave: () => void }).releaseSlowQuizSave(),
  );
  await expect(page.getByText("Набор сохранён", { exact: true })).toBeVisible();
  const drafts = await page.evaluate((key) => {
    const keys = Object.keys(localStorage).filter((name) =>
      name.startsWith("meowquiz:editor-draft:"),
    );
    return {
      oldPresent: localStorage.getItem(key) !== null,
      titles: keys.map(
        (name) =>
          (JSON.parse(localStorage.getItem(name) ?? "{}") as { quiz: { title: string } }).quiz
            .title,
      ),
    };
  }, oldKey);
  expect(drafts.oldPresent).toBe(false);
  expect(drafts.titles).toEqual(["Новое после сброса"]);
});

test("conflicting legacy files show an accessible warning at startup", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  const existingId = `q${"a".repeat(32)}`;
  await putIndexedTexts(page, [
    { key: `quizzes/${existingId}.json`, text: schema2Quiz("Новая игра", "Новый вопрос") },
    {
      key: "quiz-aliases.json",
      text: JSON.stringify({ v: 1, aliases: { Игра: existingId } }),
    },
    { key: "quizzes/Игра.json", text: schema2Quiz("Старая игра", "Старый вопрос") },
  ]);
  await page.reload();
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Конфликтующие старые наборы сохранены в резервной копии" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("(файлов: 1)");
});

test("conflicting legacy files after a backup restore show a warning notice", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  const existingId = `q${"a".repeat(32)}`;
  await putIndexedTexts(page, [
    { key: `quizzes/${existingId}.json`, text: schema2Quiz("Новая игра", "Новый вопрос") },
    {
      key: "quiz-aliases.json",
      text: JSON.stringify({ v: 1, aliases: { Игра: existingId } }),
    },
  ]);
  const path = "quizzes/Игра.json";
  const archive = zipSync({
    "backup.json": strToU8(
      JSON.stringify({
        format: "meowquiz.backup",
        format_version: 1,
        created_at: new Date().toISOString(),
        files: [path],
      }),
    ),
    [path]: strToU8(schema2Quiz("Старая игра", "Старый вопрос")),
  });
  await openSettings(page, "data");
  await page.getByTestId("restore-input").setInputFiles({
    name: "conflict.mquiz",
    mimeType: "application/zip",
    buffer: Buffer.from(archive),
  });
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Данные восстановлены. Конфликтующие старые наборы" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("(файлов: 1)");
});

test("the editor imports a single old JSON file", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await page.getByRole("button", { name: /Импортировать набор/ }).click();
  await page.getByTestId("bundle-input").setInputFiles({
    name: "old-set.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify(["1.0.0", ["Тема", { type: 0, text: "Старый вопрос", answer: "Ответ" }]]),
    ),
  });
  await expect(page.getByText("Импортирован «old-set»")).toBeVisible();
  await expect(page.getByTestId("editor-title")).toHaveValue("old-set");
});

test("a repeated import while one is running adds a single quiz", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  // Two picks in the same tick: the second arrives while the first is still importing.
  await page.getByTestId("bundle-input").evaluate((input: HTMLInputElement) => {
    const json = JSON.stringify(["1.0.0", ["T", { type: 0, text: "Q", answer: "A" }]]);
    for (let pick = 0; pick < 2; pick++) {
      const data = new DataTransfer();
      data.items.add(new File([json], "twice.json", { type: "application/json" }));
      input.files = data.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  await expect(page.getByText("Импортирован «twice»")).toBeVisible();
  await expect(page.locator(".quiz-list-title", { hasText: "twice" })).toHaveCount(1);
  await page.reload();
  await expect(page.locator(".quiz-list-title", { hasText: "twice" })).toHaveCount(1);
});

test.describe("zip worker that cannot load", () => {
  test.use({ serviceWorkers: "block" });
  test("export says that it failed", async ({ page, context }) => {
    await context.route("**/zip.worker*", (route) => route.abort());
    await page.goto("/");
    await page.getByTestId("open-editor").click();
    await expect(page.getByTestId("editor-title")).toBeVisible();
    await page.getByRole("button", { name: "Экспортировать .justquiz" }).click();
    await expect(page.getByText("Не удалось выполнить действие")).toBeVisible();
  });
});

test("delete cannot be pressed again while one is running", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await expect(page.getByTestId("editor-title")).toBeVisible();
  const json = JSON.stringify(["1.0.0", ["T", { type: 0, text: "Q", answer: "A" }]]);
  await page.getByTestId("bundle-input").setInputFiles({
    name: "gone.json",
    mimeType: "application/json",
    buffer: Buffer.from(json),
  });
  await expect(page.getByTestId("editor-title")).toHaveValue("gone");
  const titles = page.locator(".quiz-list-title");
  const before = await titles.count();
  // A transaction held open makes the removal wait, as a slow disk would.
  await page.evaluate(
    () =>
      new Promise<void>((held) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("success", () => {
          const store = open.result.transaction("files", "readwrite").objectStore("files");
          let release = false;
          Object.assign(globalThis, { releaseStorage: () => (release = true) });
          const spin = (): void => {
            held();
            if (!release) store.count().addEventListener("success", spin);
          };
          store.count().addEventListener("success", spin);
        });
      }),
  );
  const remove = page.getByRole("button", { name: "Удалить набор" });
  await remove.click();
  await page.locator("dialog[open]").getByRole("button").last().click();
  await expect(page.getByText("Удаляем…")).toBeVisible();
  await expect(remove).toBeDisabled();
  await page.evaluate(() => (globalThis as unknown as { releaseStorage(): void }).releaseStorage());
  await expect(page.getByText("Набор удалён")).toBeVisible();
  await expect(titles).toHaveCount(before - 1);
  await page.reload();
  await expect(titles).toHaveCount(before - 1);
});
