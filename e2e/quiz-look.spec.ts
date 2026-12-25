import { readFileSync } from "node:fs";
import { expect, openMenu, openSettings, test, type Page } from "./fixtures";

// The suite default is reduced motion, which holds a background still. Tracing is off because its
// snapshotter fetches the video's blob URL, which the app's CSP reports as a console error.
test.use({ reducedMotion: "no-preference", trace: "off" });

const CLIP = `${"a".repeat(24)}.webm`;
const QUESTION_CLIP = `${"b".repeat(24)}.webm`;
const TINY = readFileSync("fixtures/tiny.webm");
const RED = "#402020";

interface Seed {
  /** Appearance written into the first quiz. */
  look?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  /** Storage files: path without the quiz id, bytes. `$quiz` is replaced. */
  files?: Record<string, number[]>;
  questionVideo?: boolean;
}

const LOOK = { themeMode: "dark", backgroundColor: RED, panelOpacity: 0.8, backgroundDim: 0.5 };
const VIDEO_LOOK = { ...LOOK, background: `[[video:${CLIP}]]` };

/** Writes into the app's storage and reloads, so the menu reads the edited quiz. */
async function seed(page: Page, options: Seed): Promise<void> {
  await openMenu(page);
  await page.evaluate(
    async ([{ look, settings, files: media, questionVideo }, clip]) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const open = indexedDB.open("meowquiz");
        open.addEventListener("success", () => resolve(open.result));
      });
      function run<T>(op: (files: IDBObjectStore) => IDBRequest<T>): Promise<T> {
        return new Promise((resolve) => {
          const request = op(db.transaction("files", "readwrite").objectStore("files"));
          request.addEventListener("success", () => resolve(request.result));
        });
      }
      const keys = (await run((s) => s.getAllKeys())).map(String);
      const path = keys.find((key) => key.startsWith("quizzes/")) ?? "";
      const quiz = JSON.parse((await run((s) => s.get(path))).text);
      if (look) {
        quiz.schema = 3;
        quiz.appearance = look;
        if (look.background) quiz.requires = ["appearance-media"];
      }
      if (questionVideo) quiz.themes[0].questions[1].text += ` [[video:${clip}]]`;
      await run((s) => s.put({ kind: "text", text: JSON.stringify(quiz) }, path));
      if (settings) {
        const saved = JSON.parse((await run((s) => s.get("settings.json"))).text);
        const text = JSON.stringify({ ...saved, ...settings });
        await run((s) => s.put({ kind: "text", text }, "settings.json"));
      }
      const id = path.slice("quizzes/".length, -".json".length);
      for (const [name, bytes] of Object.entries(media ?? {})) {
        const value = { kind: "bytes", bytes: new Uint8Array(bytes).buffer };
        await run((s) => s.put(value, name.replace("$quiz", id)));
      }
      db.close();
    },
    [options, QUESTION_CLIP] as const,
  );
  await openMenu(page);
}

const videoSeed: Seed = { look: VIDEO_LOOK, files: { [`media/$quiz/${CLIP}`]: [...TINY] } };

async function toTeams(page: Page): Promise<void> {
  await page.getByTestId("start-game").click();
  await expect(page.getByTestId("start-quiz")).toBeVisible();
}

async function toBoard(page: Page): Promise<void> {
  await toTeams(page);
  await page.getByTestId("start-quiz").click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
}

async function toMenu(page: Page): Promise<void> {
  await page.goBack();
  const leave = page.getByRole("button", { name: "Сохранить и выйти" });
  await leave.click();
  await expect(page.getByTestId("start-game")).toBeVisible();
}

const bg = (page: Page) =>
  page.evaluate(() => document.documentElement.style.getPropertyValue("--bg"));
const clip = (page: Page) => page.locator("video.stage-background");
const playing = (page: Page) =>
  clip(page).evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0);
const paused = (page: Page) => clip(page).evaluate((v: HTMLVideoElement) => v.paused);
const mark = (page: Page) => clip(page).evaluate((v) => v.setAttribute("data-mark", "first"));

test("a quiz look reaches both windows, survives reload and leaves with the game", async ({
  page,
  context,
}) => {
  await seed(page, { look: LOOK });
  const app = await bg(page);
  await toBoard(page);
  const own = await bg(page);
  expect(own).not.toBe(app);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect.poll(() => bg(viewer)).toBe(own);
  // The first paint of the next start reads this: a quiz's colours must not be in it.
  const stored = await page.evaluate(() => localStorage.getItem("meowquiz:appearance") ?? "");
  expect(stored).not.toContain(own);

  await page.reload();
  await expect.poll(() => bg(page)).toBe(own);
  await toMenu(page);
  await expect.poll(() => bg(page)).toBe(app);
});

test("the team screen switches the quiz look off and remembers it", async ({ page }) => {
  await seed(page, { look: LOOK });
  const app = await bg(page);
  await toTeams(page);
  const toggle = page.getByTestId("team-quiz-look");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => bg(page)).not.toBe(app);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect.poll(() => bg(page)).toBe(app);
  await openMenu(page);
  await toTeams(page);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(await bg(page)).toBe(app);
});

test("a quiz without a look has no switch", async ({ page }) => {
  await openMenu(page);
  await toTeams(page);
  await expect(page.getByTestId("team-quiz-look")).toHaveCount(0);
});

test("a video background plays in one window and pauses for a question video", async ({
  page,
  context,
}) => {
  await seed(page, {
    ...videoSeed,
    questionVideo: true,
    files: { ...videoSeed.files, [`media/$quiz/${QUESTION_CLIP}`]: [...TINY] },
  });
  await toBoard(page);
  await expect.poll(() => playing(page)).toBe(true);

  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await mark(page);
  await expect.poll(() => playing(viewer)).toBe(true);
  await expect.poll(() => paused(page)).toBe(true);
  await mark(viewer);

  await page.getByTestId("tile-0-1").click();
  await viewer.getByTestId("enable-sound").click();
  await page.getByTestId("video-play").click();
  await expect.poll(() => paused(viewer)).toBe(true);
  await page.getByTestId("video-play").click();
  await expect.poll(() => paused(viewer)).toBe(false);
  // Two heartbeats later the element is still the same one.
  await viewer.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const channel = new BroadcastChannel("meowquiz-session");
        let seen = 0;
        channel.addEventListener("message", (event) => {
          if (event.data?.type === "snapshot" && ++seen === 2) {
            channel.close();
            resolve();
          }
        });
      }),
  );
  await expect(clip(viewer)).toHaveAttribute("data-mark", "first");
  await expect(clip(page)).toHaveAttribute("data-mark", "first");
  await expect(clip(viewer)).toHaveCount(1);
});

test("changing the dimming does not replace the background element", async ({ page }) => {
  await seed(page, {
    settings: { backgroundImage: CLIP, backgroundDim: 0.6 },
    files: { [`backgrounds/${CLIP}`]: [...TINY] },
  });
  await expect.poll(() => playing(page)).toBe(true);
  await mark(page);
  await openSettings(page, "look");
  const slider = page.getByRole("slider", { name: /Затемнение/ });
  await slider.focus();
  await slider.press("End");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg-dim")))
    .toBe("0.85");
  await expect(clip(page)).toHaveAttribute("data-mark", "first");
});

test("a silent background video asks the projector for no sound", async ({ page, context }) => {
  await seed(page, videoSeed);
  await toBoard(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect.poll(() => playing(viewer)).toBe(true);
  await page.getByTestId("tile-0-1").click();
  await expect(viewer.getByTestId("viewer-question")).toBeVisible();
  await expect(viewer.getByTestId("enable-sound")).toHaveCount(0);
});

test("reduced motion keeps the video still in both windows", async ({ page, context }) => {
  await seed(page, { ...videoSeed, settings: { reducedMotion: true } });
  await toBoard(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer");
  await expect(clip(viewer)).toHaveCount(1);
  await expect.poll(() => paused(viewer)).toBe(true);
  expect(await paused(page)).toBe(true);
});

test("the system reduced-motion preference stops the video, live", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await seed(page, videoSeed);
  await toTeams(page);
  await expect(clip(page)).toHaveCount(1);
  expect(await paused(page)).toBe(true);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(() => playing(page)).toBe(true);
});

for (const [name, files] of [
  ["missing", {}],
  ["broken", { [`media/$quiz/${CLIP}`]: [1, 2, 3, 4] }],
] as const) {
  test(`a ${name} background file leaves the plain canvas`, async ({ page }) => {
    await seed(page, { look: VIDEO_LOOK, files: { ...files } as Seed["files"] });
    await toBoard(page);
    await expect(clip(page)).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue("--bg-image-opacity")),
      )
      .toBe("0");
  });
}
