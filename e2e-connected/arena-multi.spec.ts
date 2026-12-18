import { expect, test } from "../e2e/fixtures";
import { MANUAL_SETTINGS } from "../e2e/manual-settings";
import { signedInAs } from "./helpers";

const QUIZ_ID = "q00000000000000000000000000000003";
const QUIZ = {
  schema: 3,
  title: "Arena Multi",
  version: "1",
  themes: [
    {
      name: "Colours",
      questions: [
        {
          type: "multi",
          text: "Pick Red and Blue",
          options: ["Red", "Green", "Blue"],
          correct: [0, 2],
        },
      ],
    },
  ],
};

async function seed(page: import("@playwright/test").Page) {
  await page.goto("/");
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
        store.put({ kind: "text", text: settings }, "settings.json");
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("error", () => reject(tx.error));
      });
      db.close();
    },
    {
      quiz: QUIZ,
      settings: JSON.stringify({ ...JSON.parse(MANUAL_SETTINGS), lastQuizId: QUIZ_ID }),
      id: QUIZ_ID,
    },
  );
  await page.reload();
}

test("Arena hosts a schema-3 multiple-correct quiz and grades the exact set", async ({
  page,
  browser,
  context,
}) => {
  await signedInAs(context, `arena-multi-${crypto.randomUUID()}`);
  await page.route("**/api/auth/session", (route) => route.fulfill({ json: {} }));
  await seed(page);
  await page.getByTestId("arena-host").click();
  await expect(page).toHaveURL(/\/arena\?host=1$/);
  await page.getByTestId("arena-sign-in").click();
  await expect(page.getByTestId("arena-create")).toBeEnabled();
  await page.getByTestId("arena-create").click();
  const code = await page.getByTestId("arena-code").innerText();
  await expect(code).toMatch(/^[A-Za-z0-9]{8}$/);

  const origin = new URL(page.url()).origin;
  const phoneCtx = await browser.newContext({
    baseURL: origin,
    viewport: { width: 360, height: 740 },
    locale: "en-US",
  });
  const phone = await phoneCtx.newPage();
  const frames: string[] = [];
  phone.on("websocket", (ws) =>
    ws.on("framereceived", ({ payload }) => frames.push(String(payload))),
  );
  try {
    await phone.goto("/");
    await phone.getByTestId("arena-enter").click();
    await phone.getByTestId("arena-join-code").fill(code);
    await phone.getByTestId("arena-join").click();
    await expect(phone.getByTestId("arena-name")).toBeVisible();

    await page.getByTestId("arena-start").click();
    const red = phone.locator(".ar-option").filter({ hasText: "Red" });
    const blue = phone.locator(".ar-option").filter({ hasText: "Blue" });
    await expect(red).toBeEnabled();
    await red.click();
    await blue.click();
    await expect(red).toHaveAttribute("aria-pressed", "true");
    await expect(blue).toHaveAttribute("aria-pressed", "true");
    for (const option of [red, blue]) {
      await expect(option.locator(".ar-option-picked")).toBeVisible();
      await expect(option.locator(".ar-option-picked .visually-hidden")).toHaveText("Your answer");
    }
    expect(frames.join("\n")).not.toMatch(/correctIndex/);
    await phone.getByTestId("arena-submit").click();
    await expect(phone.getByTestId("arena-stored")).toBeVisible();

    await page.getByTestId("arena-reveal").click();
    await expect(phone.locator('[data-correct="true"]')).toHaveCount(2);
    await expect(red).toHaveAttribute("data-correct", "true");
    await expect(blue).toHaveAttribute("data-correct", "true");
    await expect(phone.locator(".ar-option-verdict .visually-hidden").first()).toHaveText(
      "Correct",
    );
    await expect(phone.locator(".ar-option-verdict svg")).toHaveCount(2);
    for (const option of [red, blue]) {
      await expect(option.locator(".ar-option-picked")).toBeVisible();
      await expect(option.locator(".ar-option-picked .visually-hidden")).toHaveText("Your answer");
      await expect(option.locator(".ar-option-verdict .visually-hidden")).toHaveText("Correct");
    }
    await phone.emulateMedia({ forcedColors: "active" });
    for (const option of [red, blue]) {
      const cue = option.locator(".ar-option-picked");
      await expect(cue).toBeVisible();
      const style = await cue.evaluate((element) => {
        const computed = getComputedStyle(element);
        return {
          borderStyle: computed.borderTopStyle,
          borderWidth: Number.parseFloat(computed.borderTopWidth),
          borderColor: computed.borderTopColor,
          width: element.getBoundingClientRect().width,
        };
      });
      expect(style).toMatchObject({ borderStyle: "solid" });
      expect(style.borderWidth).toBeGreaterThanOrEqual(2);
      expect(style.borderColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(style.width).toBeGreaterThan(0);
    }
    await phone.emulateMedia({ forcedColors: "none" });

    page.once("dialog", (dialog) => dialog.accept());
    await page.getByTestId("arena-end").click();
    await expect(page.getByTestId("arena-results")).toBeVisible();
    await page.getByTestId("arena-tab-questions").click();
    await expect(page.getByTestId("arena-questions")).toContainText("Pick Red and Blue");
    await expect(page.getByTestId("arena-questions")).toContainText("A. Red ✓ Верно");
    await expect(page.getByTestId("arena-questions")).toContainText("C. Blue ✓ Верно");
    await expect(phone.getByTestId("arena-screen")).toHaveAttribute("data-phase", "results");
  } finally {
    await phoneCtx.close();
  }
});
