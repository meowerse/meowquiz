import { test as base, expect, type Page } from "@playwright/test";
import { MANUAL_SETTINGS } from "./manual-settings";

/** Read the committed game from IndexedDB independently of the projector snapshot. */
export const savedText = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const get = open.result.transaction("files").objectStore("files").get("session.json");
          open.result.close();
          get.addEventListener("error", () => reject(get.error));
          get.addEventListener("success", () => {
            resolve((get.result as { text?: string } | undefined)?.text ?? "{}");
          });
        });
      }),
  );

/** Waits for finite CSS animations so axe never scans a half-faded frame. */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(finite.map((animation) => animation.finished));
  });
}

/**
 * Every E2E test fails on uncaught errors, console errors (including CSP
 * violations) and any request that leaves localhost. MeowQuiz is offline-only.
 */
/**
 * A fresh install turns the verdict auto-return on (5 s). Specs that were written for a manual
 * "Next" run with it off: an existing settings file without the key loads as off, so a minimal
 * one is seeded before the page boots (only when none exists, so a spec's own saves survive a
 * reload). `e2e/motion.spec.ts` sets `manualVerdict: false` to test the real default.
 */
export const SEED_MANUAL_VERDICT = `(() => {
  const open = indexedDB.open("meowquiz", 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains("files")) open.result.createObjectStore("files");
  };
  open.onsuccess = () => {
    const db = open.result;
    const tx = db.transaction("files", "readwrite");
    const store = tx.objectStore("files");
    const get = store.get("settings.json");
    get.onsuccess = () => {
      if (get.result === undefined) {
        store.put({ kind: "text", text: ${JSON.stringify(MANUAL_SETTINGS)} }, "settings.json");
      }
    };
    tx.oncomplete = () => db.close();
  };
})();`;

export const test = base.extend<{ offlineGuard: void; manualVerdict: boolean; seed: void }>({
  manualVerdict: [true, { option: true }],
  seed: [
    async ({ context, manualVerdict }, use) => {
      if (manualVerdict) await context.addInitScript(SEED_MANUAL_VERDICT);
      await use();
    },
    { auto: true },
  ],
  offlineGuard: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") problems.push(`console: ${message.text()}`);
      });
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.protocol === "blob:" || url.protocol === "data:") return;
        const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
        if (!local) problems.push(`remote request: ${request.url()}`);
      });
      await use();
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export async function openMenu(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
}

export type SettingsTab = "general" | "game" | "look" | "data";

/** Opens Settings (if closed) and shows the given tab; the dialog remembers the last one. */
export async function openSettings(page: Page, tab: SettingsTab = "general"): Promise<void> {
  const dialog = page.getByRole("dialog", { name: /^(Settings|Настройки)$/ });
  if (!(await dialog.isVisible())) {
    await page.getByRole("button", { name: /^(Settings|Настройки)$/ }).click();
  }
  await page.locator(`#settings-tab-${tab}`).click();
}

export async function startGame(
  page: Page,
  options: { teams?: string[]; tile?: string } = {},
): Promise<void> {
  await openMenu(page);
  await page.getByTestId("start-game").click();
  const names = options.teams ?? ["Альфа", "Бета"];
  for (const [index, name] of names.entries()) {
    await page.getByTestId(`team-name-${index}`).fill(name);
  }
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByTestId(options.tile ?? "tile-0-1").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();
}

/**
 * 44px touch target with a 0.5px tolerance: Firefox lays out 44px boxes as 43.99997px
 * (sub-pixel rounding of rem/scale math). A real shortfall is always whole pixels.
 */
export const TOUCH_MIN = 43.5;

/** No horizontal overflow and no visible control under 44x44 on the current screen. */
export async function expectTouchClean(page: Page): Promise<void> {
  const result = await page.evaluate(
    (min) => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      small: [...document.querySelectorAll<HTMLElement>("button, a, select, input, textarea")]
        .filter((element) => {
          const box = element.getBoundingClientRect();
          // Visually hidden file inputs are 1x1 on purpose.
          return (
            element.getAttribute("type") !== "file" &&
            box.width > 0 &&
            !element.closest("[inert]") &&
            (box.width < min || box.height < min)
          );
        })
        .map((element) => element.dataset.testid ?? element.textContent?.trim() ?? element.tagName),
    }),
    TOUCH_MIN,
  );
  expect(result.overflow).toBeLessThanOrEqual(1);
  expect(result.small).toEqual([]);
}
