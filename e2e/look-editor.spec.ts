import AxeBuilder from "@axe-core/playwright";
import { truncateSync, writeFileSync } from "node:fs";
import { expect, TOUCH_MIN, openMenu, openSettings, settled, test, type Page } from "./fixtures";

const IMAGE = "fixtures/pixel.png";
const CLIP = "fixtures/tiny.webm";

const storedKeys = (page: Page, prefix: string) =>
  page.evaluate(
    (wanted) =>
      new Promise<string[]>((resolve) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("success", () => {
          const keys = open.result.transaction("files").objectStore("files").getAllKeys();
          keys.addEventListener("success", () => {
            open.result.close();
            resolve(keys.result.map(String).filter((key) => key.startsWith(wanted)));
          });
        });
      }),
    prefix,
  );

async function setValue(page: Page, testId: string, value: string): Promise<void> {
  await page.getByTestId(testId).evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, next);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function openLook(page: Page): Promise<void> {
  await page.getByTestId("quiz-look").locator("> summary").click();
}

async function openEditorLook(page: Page): Promise<void> {
  await openMenu(page);
  await page.getByTestId("open-editor").click();
  await openLook(page);
}

/** Drops a fixture on an element the way a file manager would. */
async function drop(page: Page, testId: string, name: string, type: string, base64: string) {
  const data = await page.evaluateHandle(
    ([file = "", mime = "", bytes = ""]) => {
      const transfer = new DataTransfer();
      const raw = Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0));
      transfer.items.add(new File([raw], file, { type: mime }));
      return transfer;
    },
    [name, type, base64],
  );
  await page.getByTestId(testId).dispatchEvent("dragover", { dataTransfer: data });
  await page.getByTestId(testId).dispatchEvent("drop", { dataTransfer: data });
}

test("own look copies the app look, undoes, and travels with the quiz", async ({
  page,
  browser,
}) => {
  await openMenu(page);
  await openSettings(page, "look");
  await page.getByTestId("background-input").setInputFiles(IMAGE);
  await expect(page.getByTestId("background-preview").locator("img")).toBeVisible();
  await page.getByTestId("custom-colors").locator("summary").click();
  await setValue(page, "accent-color", "#ff8a00");
  await page.getByRole("button", { name: "Готово" }).click();

  await page.getByTestId("open-editor").click();
  await openLook(page);
  const own = page.getByTestId("look-own");
  await expect(own).toHaveAttribute("aria-checked", "false");
  await own.click();
  await expect(own).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("look-accent-color")).toHaveValue("#ff8a00");
  const preview = page.getByTestId("look-background-preview").locator("img");
  await expect(preview).toBeVisible();

  await page.getByTestId("editor-undo").click();
  await expect(own).toHaveAttribute("aria-checked", "false");
  await page.getByTestId("editor-redo").click();
  await expect(own).toHaveAttribute("aria-checked", "true");

  // Dimming must not read the file again.
  const source = await preview.getAttribute("src");
  await setValue(page, "look-background-dim", "0.8");
  await expect(page.getByTestId("look-background-dim")).toHaveValue("0.8");
  await expect(preview).toHaveAttribute("src", source ?? "");

  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /Экспортировать/ }).click();
  const bundle = await (await download).path();

  const empty = await browser.newContext();
  const other = await empty.newPage();
  await openMenu(other);
  await other.getByTestId("open-editor").click();
  await expect(other.getByTestId("editor-title")).toBeVisible();
  await other.getByTestId("bundle-input").setInputFiles(bundle);
  await expect(other.getByText(/Импортирован/).first()).toBeVisible();
  await openLook(other);
  await expect(other.getByTestId("look-own")).toHaveAttribute("aria-checked", "true");
  await expect(other.getByTestId("look-accent-color")).toHaveValue("#ff8a00");
  await expect(other.getByTestId("look-background-dim")).toHaveValue("0.8");
  await expect(other.getByTestId("look-background-preview").locator("img")).toBeVisible();
  await empty.close();
});

test("a replaced app background leaves one file, and a video stands still when asked", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openMenu(page);
  await openSettings(page, "look");
  await page.getByTestId("background-input").setInputFiles(IMAGE);
  await expect.poll(() => storedKeys(page, "backgrounds/")).toHaveLength(1);
  await page.getByTestId("background-input").setInputFiles(CLIP);
  const video = page.getByTestId("background-preview").locator("video");
  await expect(video).toBeVisible();
  await expect
    .poll(() => storedKeys(page, "backgrounds/"))
    .toEqual([expect.stringMatching(/\.webm$/)]);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  // One decoder: the stage behind the dialog holds its frame while the preview plays.
  const stage = page.locator("video.stage-background");
  await expect.poll(() => stage.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);

  await openSettings(page, "general");
  await page.getByTestId("reduced-motion").click();
  await openSettings(page, "look");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
});

test("a failed look copy leaves later edits and another quiz alone", async ({ page }) => {
  await openMenu(page);
  await openSettings(page, "look");
  await page.getByTestId("background-input").setInputFiles(IMAGE);
  await expect.poll(() => storedKeys(page, "backgrounds/")).toHaveLength(1);
  await page.getByRole("button", { name: "Готово" }).click();
  await page.getByTestId("open-editor").click();
  await openLook(page);
  // The next copy hangs until the test rejects it.
  await page.evaluate(() => {
    const real = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      Blob.prototype.arrayBuffer = real;
      return new Promise((_, reject) => {
        Object.assign(window, { failCopy: () => reject(new Error("no space")) });
      });
    };
  });
  await page.getByTestId("look-own").click();
  await page.waitForFunction(() => "failCopy" in window);
  await page.getByTestId("editor-title").fill("typed during the copy");
  await page.getByTestId("editor-new").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Подтвердить" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByTestId("editor-title")).toHaveValue("Новый набор");
  await settled(page);
  await page.getByTestId("editor-title").fill("the other quiz");
  await openLook(page);
  await page.evaluate(() => (window as unknown as { failCopy: () => void }).failCopy());
  await settled(page);
  await expect(page.getByTestId("editor-title")).toHaveValue("the other quiz");
  await expect(page.getByTestId("look-own")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("quiz-look").getByRole("alert")).toHaveCount(0);
});

test("a refused background keeps the old one", async ({ page }, testInfo) => {
  await openMenu(page);
  await openSettings(page, "look");
  const input = page.getByTestId("background-input");
  await input.setInputFiles(IMAGE);
  await expect.poll(() => storedKeys(page, "backgrounds/")).toHaveLength(1);
  const before = await storedKeys(page, "backgrounds/");
  const error = page.getByTestId("background-preview").locator("~ [role=alert]");

  const large = testInfo.outputPath("large.webm");
  writeFileSync(large, Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  truncateSync(large, 50 * 1024 * 1024 + 1);
  await input.setInputFiles(large);
  await expect(error).toContainText("50");

  await input.setInputFiles({
    name: "fake.webm",
    mimeType: "video/webm",
    buffer: Buffer.from("not a video at all"),
  });
  await expect(error).toContainText("Выберите изображение или видео");

  // Recorded here rather than committed: a frame wider than the limit.
  const wide = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 3842;
    canvas.height = 16;
    const context = canvas.getContext("2d");
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: "video/webm" });
    const parts: Blob[] = [];
    recorder.addEventListener("dataavailable", (event) => parts.push(event.data));
    const stopped = new Promise((done) => recorder.addEventListener("stop", done));
    recorder.start();
    for (let frame = 0; frame < 20; frame += 1) {
      if (!context) break;
      context.fillStyle = frame % 2 ? "#000" : "#fff";
      context.fillRect(0, 0, 3842, 16);
      await new Promise((done) => requestAnimationFrame(done));
    }
    recorder.stop();
    await stopped;
    return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
  });
  await input.setInputFiles({
    name: "wide.webm",
    mimeType: "video/webm",
    buffer: Buffer.from(wide),
  });
  await expect(error).toContainText("3840");

  expect(await storedKeys(page, "backgrounds/")).toEqual(before);
  await expect(page.getByTestId("background-preview").locator("img")).toBeVisible();
});

test("drop and button both give a quiz a video background", async ({ page }) => {
  await openEditorLook(page);
  await page.getByTestId("look-own").click();
  const { readFileSync } = await import("node:fs");
  await drop(
    page,
    "look-background-preview",
    "clip.webm",
    "video/webm",
    readFileSync(CLIP).toString("base64"),
  );
  const video = page.getByTestId("look-background-preview").locator("video");
  await expect(video).toBeVisible();
  // The editor's own image drop must not have reacted to the same file.
  await expect(page.locator(".editor-screen.is-drop-target")).toHaveCount(0);
  await expect(page.getByText(/Перетаскивайте|Сначала щёлкните/)).toHaveCount(0);

  await page.getByTestId("quiz-look").getByRole("button", { name: "Убрать" }).click();
  await expect(video).toHaveCount(0);
  await page.getByTestId("look-background-input").setInputFiles(CLIP);
  await expect(video).toBeVisible();

  // Turning the look off needs no dialog; undo restores it.
  await page.getByTestId("look-own").click();
  await expect(video).toHaveCount(0);
  await page.getByTestId("editor-undo").click();
  await expect(video).toBeVisible();
});

test("look controls are accessible and fit every size, both themes and languages", async ({
  page,
}) => {
  test.slow();
  await openMenu(page);
  await openSettings(page, "look");
  await page.getByTestId("background-input").setInputFiles(CLIP);
  await expect(page.getByTestId("background-preview").locator("video")).toBeVisible();
  await page.getByRole("button", { name: "Готово" }).click();
  await page.getByTestId("open-editor").click();
  await openLook(page);
  await page.getByTestId("look-own").click();
  await page.getByTestId("look-background-input").setInputFiles(IMAGE);
  await expect(page.getByTestId("look-background-preview").locator("img")).toBeVisible();
  await page.getByTestId("look-custom-colors").locator("summary").click();

  const check = async (scope: string): Promise<void> => {
    for (const size of [
      { width: 390, height: 844 },
      { width: 960, height: 540 },
      { width: 1280, height: 720 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(size);
      await settled(page);
      // Scoped: the editor's existing answer radios are 20px and not part of this surface.
      const small = await page
        .locator(`${scope} :is(button, summary, input:not([type=file]), select)`)
        .evaluateAll(
          (nodes, min) =>
            nodes
              .map((node) => ({ node, box: node.getBoundingClientRect() }))
              .filter(({ box }) => box.width > 0 && (box.width < min || box.height < min))
              .map(({ node }) => node.outerHTML.slice(0, 120)),
          TOUCH_MIN,
        );
      expect(small).toEqual([]);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(1);
      const result = await new AxeBuilder({ page }).include(scope).analyze();
      expect(result.violations).toEqual([]);
    }
  };

  await check("[data-testid=quiz-look]");
  await page.getByTestId("look-mode").getByRole("button", { name: "Светлая" }).click();
  await check("[data-testid=quiz-look]");

  await page.getByRole("button", { name: "Меню" }).click();
  await page.getByRole("button", { name: /Не сохранять/ }).click();
  await openSettings(page, "look");
  await check(".settings-dialog");
  await openSettings(page, "general");
  await page.getByRole("button", { name: "Светлая" }).click();
  await page.getByRole("button", { name: "English" }).click();
  await openSettings(page, "look");
  await expect(page.getByRole("switch", { name: "Use quiz looks" })).toBeVisible();
  await check(".settings-dialog");
});
