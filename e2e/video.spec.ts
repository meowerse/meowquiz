import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import {
  expect,
  expectTouchClean,
  openMenu,
  openSettings,
  settled,
  test,
  TOUCH_MIN,
  type Page,
} from "./fixtures";

const CLIP = "fixtures/tiny.webm";
const videos = (page: Page) => page.locator('[data-testid="stage-video"] video');
const state = (page: Page, slot: string) =>
  page
    .locator(`[data-video-slot="${slot}"] video`)
    .evaluate((v: HTMLVideoElement) => ({ paused: v.paused, muted: v.muted, at: v.currentTime }));

async function attach(page: Page, button: string, clip = CLIP): Promise<void> {
  const card = page.locator(".editor-question").nth(1);
  await card.getByRole("button", { name: button }).click();
  await page.getByTestId("question-video-input").setInputFiles(clip);
  await expect(page.getByText("Видео добавлено", { exact: true }).first()).toBeVisible();
}

/** Saves question 2 with a video in its text and in its answer, then opens it in a game. */
async function playable(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await attach(page, "Добавить видео");
  await attach(page, "Видео в ответ 2", "fixtures/tiny-answer.webm");
  // The toast above may still be the first attach's; wait for the token itself.
  await expect(page.getByTestId("editor-answer-1")).toHaveValue(/video:/);
  const answer = await page.getByTestId("editor-answer-1").inputValue();
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  return /\[\[video:([^\]]+)\]\]/.exec(answer)?.[1] ?? "";
}

async function openQuestion(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Меню" }).click();
  await page.getByTestId("start-game").click();
  await page.getByTestId("start-quiz").click();
  await page.getByTestId("tile-0-1").click();
  await expect(page.getByTestId("video-bar")).toBeVisible();
}

test("the editor attaches by button and drop, previews on demand and removes", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  const card = page.locator(".editor-question").nth(1);
  await attach(page, "Добавить видео");
  await expect(page.getByTestId("editor-question-1")).toHaveValue(
    /\[\[video:[0-9a-f]{24}\.webm\]\]/,
  );
  // Nothing is read into memory until the host asks for the preview.
  await expect(card.locator("video")).toHaveCount(0);
  await card.getByRole("button", { name: "Посмотреть видео" }).click();
  await expect(card.locator("video")).toHaveJSProperty("videoWidth", 160);
  await expect(card.locator("video")).toHaveJSProperty("paused", true);
  await card.getByTestId("remove-video").click();
  await expect(page.getByTestId("editor-question-1")).not.toHaveValue(/video:/);

  const data = [...readFileSync(CLIP)];
  const transfer = await page.evaluateHandle((bytes) => {
    const files = new DataTransfer();
    files.items.add(new File([new Uint8Array(bytes)], "clip.webm", { type: "video/webm" }));
    return files;
  }, data);
  await page.getByTestId("editor-question-1").click();
  await page.getByTestId("editor-question-1").dispatchEvent("drop", { dataTransfer: transfer });
  await expect(page.getByTestId("editor-question-1")).toHaveValue(/\[\[video:/);

  // A file that is not really a video is refused.
  await card.getByRole("button", { name: "Добавить видео" }).click();
  await page.getByTestId("question-video-input").setInputFiles({
    name: "fake.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.from("not a video at all"),
  });
  await expect(page.getByText("Поддерживаются только видео MP4")).toBeVisible();
  for (const name of ["Добавить изображение", "Добавить видео"]) {
    const box = await card.getByRole("button", { name }).boundingBox();
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(TOUCH_MIN);
  }
});

test("the host drives the player window, and the answer video stays secret", async ({
  page,
  context,
}) => {
  const answerFile = await playable(page);
  expect(answerFile).toMatch(/webm$/);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await openQuestion(page);

  await expect(viewer.getByTestId("enable-sound")).toBeVisible();
  await viewer.getByTestId("enable-sound").click();
  await expect(videos(viewer)).toHaveCount(1);
  // Never autoplays.
  expect((await state(viewer, "q:0")).paused).toBe(true);

  await page.getByTestId("video-play").click();
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(false);
  expect((await state(viewer, "q:0")).muted).toBe(false);
  expect((await state(page, "q:0")).muted).toBe(true);
  await expect.poll(async () => (await state(page, "q:0")).paused).toBe(false);

  await page.keyboard.press("k");
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(true);

  await page.getByTestId("video-seek").fill("4");
  await expect.poll(async () => Math.round((await state(viewer, "q:0")).at)).toBe(4);
  // Keys on a focused seek control neither reveal nor leave the question.
  await page.getByTestId("video-seek").focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("video-bar")).toBeVisible();
  await expect(viewer.getByTestId("viewer-answer")).toHaveCount(0);

  const big = viewer.locator(".stage-video.is-big");
  await page.keyboard.press("b");
  await expect(big).toBeVisible();
  const box = await big.boundingBox();
  expect(box?.width).toBe(viewer.viewportSize()?.width);
  await expect(page.locator(".stage-video.is-big")).toHaveCount(0);
  await viewer.keyboard.press("Escape");
  await expect(big).toHaveCount(0);
  await page.getByTestId("video-big").click();
  await expect(big).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(big).toHaveCount(0);
  await expect(page.getByTestId("video-bar")).toBeVisible();

  await settled(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(axe.violations).toEqual([]);
  await expectTouchClean(page);

  // Secrecy: neither the window nor the published snapshot names the answer video.
  const snapshot = () =>
    viewer.evaluate(() => localStorage.getItem("meowquiz:session-snapshot") ?? "");
  expect(await snapshot()).toContain("[[video:");
  expect(await snapshot()).not.toContain(answerFile);
  expect(await viewer.content()).not.toContain(answerFile);
  await expect(videos(viewer)).toHaveCount(1);

  await page.keyboard.press("j");
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(false);
  await page.getByTestId("reveal-answer").click();
  await expect(viewer.getByTestId("viewer-answer")).toBeVisible();
  expect(await snapshot()).toContain(answerFile);
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(true);
  await expect(videos(viewer)).toHaveCount(2);

  // One video at a time.
  await page.getByTestId("video-slot-a:0").click();
  await page.getByTestId("video-play").click();
  await expect.poll(async () => (await state(viewer, "a:0")).paused).toBe(false);
  expect((await state(viewer, "q:0")).paused).toBe(true);
});

test("a player window opened late gets the current position and can play", async ({
  page,
  context,
}) => {
  await playable(page);
  await openQuestion(page);
  // Alone, the host plays with sound and Big screen fills this window.
  await page.getByTestId("video-seek").fill("5");
  await page.getByTestId("video-big").click();
  await expect(page.locator(".stage-video.is-big")).toBeVisible();
  await expect(page.getByTestId("video-play")).toBeVisible();
  expect((await state(page, "q:0")).muted).toBe(false);
  await page.keyboard.press("Escape");
  await expect(page.locator(".stage-video.is-big")).toHaveCount(0);

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await viewer.getByTestId("enable-sound").click();
  await expect.poll(async () => Math.round((await state(viewer, "q:0")).at)).toBe(5);
  expect((await state(viewer, "q:0")).paused).toBe(true);
  await page.getByTestId("video-play").click();
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(false);

  // Leaving the question stops everything.
  await page.getByTestId("reveal-answer").click();
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(true);
});

test("a bundle round trip keeps the videos", async ({ page }) => {
  const answerFile = await playable(page);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Экспорт" }).click();
  const path = await (await download).path();
  await page.getByTestId("bundle-input").setInputFiles({
    name: "video.justquiz",
    mimeType: "application/zip",
    buffer: readFileSync(path),
  });
  await expect(page.getByTestId("editor-answer-1")).toHaveValue(new RegExp(answerFile));
  const card = page.locator(".editor-question").nth(1);
  await card.getByRole("button", { name: "Посмотреть видео" }).first().click();
  await expect(card.locator("video")).toHaveJSProperty("videoWidth", 160);
});

test("the timer does not autostart on a video question, and a refused play is reported", async ({
  page,
  context,
}) => {
  await openMenu(page);
  await openSettings(page, "game");
  await page.getByTestId("timer-seconds").selectOption("30");
  await page.getByTestId("timer-autostart").selectOption("3");
  await page.getByRole("button", { name: "Готово" }).click();
  await playable(page);
  const viewer = await context.newPage();
  await viewer.addInitScript(() => {
    HTMLMediaElement.prototype.play = () =>
      Promise.reject(new DOMException("no gesture", "NotAllowedError"));
  });
  await viewer.goto("/viewer");
  await openQuestion(page);
  await viewer.getByTestId("enable-sound").click();
  await page.getByTestId("video-play").click();
  await expect(page.getByTestId("video-warning")).toContainText("Включить звук");
  await expect(viewer.getByTestId("enable-sound")).toBeVisible();

  await expect(page.getByTestId("operator-timer-wait")).toHaveCount(0);
  // A question without a video still autostarts, so the guard is the video.
  await page.getByTestId("reveal-answer").click();
  await page.keyboard.press("1");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("board-grid")).toBeVisible();
  await page.getByTestId("tile-0-2").click();
  await expect(page.getByTestId("operator-timer-wait")).toBeVisible();
});

test("video keys work by code, and a focused slider never reveals or leaves", async ({ page }) => {
  await playable(page);
  await openQuestion(page);
  const big = page.getByTestId("video-big");
  await page.keyboard.press("KeyB");
  await expect(big).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(big).toHaveAttribute("aria-pressed", "false");
  for (const slider of ["video-seek", "video-volume"]) {
    await expect(page.getByTestId("video-seek")).toBeEnabled();
    await page.getByTestId(slider).focus();
    for (const key of ["Space", "Enter", "Digit1", "Digit2", "Escape"]) {
      await page.keyboard.press(key);
    }
    await expect(page.getByTestId("video-bar")).toBeVisible();
    await expect(page.getByTestId("reveal-answer")).toBeVisible();
  }
});

for (const theme of ["Тёмная", "Светлая"] as const) {
  test(`video controls pass geometry and axe (${theme})`, async ({ page, context }) => {
    await openMenu(page);
    await openSettings(page, "general");
    await page.getByRole("button", { name: theme }).click();
    await page.getByRole("button", { name: "Готово" }).click();
    await page.getByTestId("open-editor").click();
    await attach(page, "Добавить видео");
    await page.getByTestId("editor-save").click();
    await expect(page.getByText("Набор сохранён")).toBeVisible();
    await openQuestion(page);
    const viewer = await context.newPage();
    await viewer.goto("/viewer");
    await viewer.getByTestId("enable-sound").click();
    await expect(viewer.locator("video")).toHaveCount(1);
    for (const size of [
      { width: 960, height: 540 },
      { width: 1280, height: 720 },
      { width: 1920, height: 1080 },
    ]) {
      for (const target of [page, viewer]) {
        await target.setViewportSize(size);
        await settled(target);
        await expectTouchClean(target);
        expect((await new AxeBuilder({ page: target }).analyze()).violations).toEqual([]);
      }
    }
  });
}
