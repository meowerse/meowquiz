import { expect, test } from "./fixtures";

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
