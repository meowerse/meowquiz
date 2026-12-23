import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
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

/** The question video takes the free stage and nothing is pushed off screen. */
async function expectStageFilled(page: Page, size: { width: number; height: number }) {
  const video = await page.locator('[data-video-slot="q:0"] video').boundingBox();
  const footer = await page.locator(".viewer-footer").boundingBox();
  expect(video?.height).toBeGreaterThan(size.height * 0.5);
  expect((video?.y ?? 0) + (video?.height ?? 0)).toBeLessThanOrEqual(footer?.y ?? 0);
  expect((footer?.y ?? 0) + (footer?.height ?? 0)).toBeLessThanOrEqual(size.height);
  const overflow = await page.evaluate(() => [
    document.documentElement.scrollWidth - innerWidth,
    document.documentElement.scrollHeight - innerHeight,
  ]);
  expect(overflow).toEqual([0, 0]);
}

const mediaKeys = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("success", () => {
          const keys = open.result.transaction("files").objectStore("files").getAllKeys();
          keys.addEventListener("success", () => {
            open.result.close();
            resolve(keys.result.map(String).filter((key) => key.startsWith("media/")));
          });
        });
      }),
  );

test("a natural end on the host does not cut off a lagging player window", async ({
  page,
  context,
}) => {
  await playable(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await openQuestion(page);
  await viewer.getByTestId("enable-sound").click();
  await page.getByTestId("video-play").click();
  await expect.poll(async () => (await state(viewer, "q:0")).paused).toBe(false);
  await expect.poll(async () => (await state(page, "q:0")).paused).toBe(false);
  await viewer.locator('[data-video-slot="q:0"] video').evaluate((v: HTMLVideoElement) => {
    v.currentTime = 1;
  });
  await page.locator('[data-video-slot="q:0"] video').evaluate((v: HTMLVideoElement) => {
    v.currentTime = v.duration - 0.1;
  });
  // The host knows it ended...
  await expect(page.getByTestId("video-play")).toHaveAccessibleName(/^Пуск/);
  const at = (await state(viewer, "q:0")).at;
  // ...and the player window keeps going to its own end.
  await expect.poll(async () => (await state(viewer, "q:0")).at).toBeGreaterThan(at + 1);
  expect((await state(viewer, "q:0")).paused).toBe(false);
});

test("the sound button stays clickable over the big screen", async ({ page, context }) => {
  await playable(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await openQuestion(page);
  await expect(viewer.getByTestId("enable-sound")).toBeVisible();
  await page.getByTestId("video-big").click();
  await expect(viewer.locator(".stage-video.is-big")).toBeVisible();
  // click() fails if anything covers the button.
  await viewer.getByTestId("enable-sound").click();
  await expect(viewer.getByTestId("enable-sound")).toHaveCount(0);
});

test("the player window's failure has its own warning, and other slots are ignored", async ({
  page,
  context,
}) => {
  await playable(page);
  const viewer = await context.newPage();
  await viewer.addInitScript(() => {
    HTMLMediaElement.prototype.play = () =>
      Promise.reject(new DOMException("codec", "NotSupportedError"));
  });
  await viewer.goto("/viewer");
  await openQuestion(page);
  await viewer.getByTestId("enable-sound").click();
  await page.getByTestId("video-big").click();
  await expect(page.getByTestId("video-big")).toHaveAttribute("aria-pressed", "true");
  // A report about a slot that is not active changes nothing.
  await viewer.evaluate(() => {
    const { epoch } = JSON.parse(localStorage.getItem("meowquiz:session-snapshot") ?? "{}");
    const channel = new BroadcastChannel("meowquiz-session");
    for (const event of ["failed", "dismiss"]) {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
      channel.postMessage({ type: "viewer-video", version: 1, hostId: epoch, slot: "o3:0", event });
    }
    channel.close();
  });
  await page.getByTestId("video-play").click();
  await expect(page.getByTestId("video-warning")).toContainText("не может воспроизвести");
  await expect(page.getByTestId("video-big")).toHaveAttribute("aria-pressed", "true");
  await expect(viewer.getByTestId("enable-sound")).toHaveCount(0);
});

test("a video repeated in one field renders once", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await attach(page, "Добавить видео");
  const field = page.getByTestId("editor-question-1");
  const text = await field.inputValue();
  await field.fill(`${text} ${/\[\[video:[^\]]+\]\]/.exec(text)?.[0] ?? ""}`);
  await page.getByTestId("editor-save").click();
  await expect(page.getByText("Набор сохранён")).toBeVisible();
  await openQuestion(page);
  await expect(videos(page)).toHaveCount(1);
});

test("discarding a never-saved quiz removes its media", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByRole("button", { name: "Добавить видео" }).first().click();
  await page.getByTestId("question-video-input").setInputFiles(CLIP);
  await expect.poll(async () => (await mediaKeys(page)).length).toBe(1);
  expect((await mediaKeys(page))[0]).toMatch(/^media\/draft-/);
  await page.getByRole("button", { name: "Меню" }).click();
  await page.getByTestId("editor-leave-discard").click();
  await expect.poll(() => mediaKeys(page)).toEqual([]);
});

test("a video that arrives after its field changed leaves no file", async ({ page }) => {
  await page.addInitScript(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const gate = new Promise<void>((resolve) => {
      Object.assign(globalThis, { releaseDigest: resolve });
    });
    crypto.subtle.digest = async (...args) => {
      // Only the clip is large enough to be held back.
      if (args[1].byteLength > 1000) await gate;
      return digest(...args);
    };
  });
  await page.goto("/");
  await page.getByTestId("open-editor").click();
  await page.getByTestId("editor-new").click();
  await page.getByRole("button", { name: "Добавить видео" }).first().click();
  await page.getByTestId("question-video-input").setInputFiles(CLIP);
  await page.getByTestId("editor-question-0").fill("changed");
  await page.evaluate(() => (globalThis as unknown as { releaseDigest(): void }).releaseDigest());
  await expect(page.getByText("Поле изменилось")).toBeVisible();
  await expect.poll(() => mediaKeys(page)).toEqual([]);
});

test("a backup from the browser carries the videos and the quiz", async ({ page }) => {
  await playable(page);
  await page.goto("/");
  await openSettings(page);
  await page.getByRole("tab", { name: "Данные" }).click();
  const downloading = page.waitForEvent("download");
  await page.getByTestId("export-backup").click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^meowquiz-backup-\d{4}-\d{2}-\d{2}T\d{6}\.mquiz$/);
  const names = Object.keys(unzipSync(readFileSync(await download.path())));
  expect(names.filter((name) => name.endsWith(".webm"))).toHaveLength(2);
  expect(names.some((name) => name.startsWith("quizzes/"))).toBe(true);
});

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
        if (target === viewer) await expectStageFilled(viewer, size);
        await expectTouchClean(target);
        expect((await new AxeBuilder({ page: target }).analyze()).violations).toEqual([]);
      }
    }
  });
}
