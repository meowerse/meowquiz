import type { Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  expectTouchClean,
  openMenu,
  openSettings,
  settled,
  startGame,
  test,
} from "./fixtures";

const SHOTS = process.env["MQ_SHOTS_DIR"] ?? "/var/tmp/mq-shots";

// This spec exercises the real default (auto-return on, 5 s on a fresh install).
test.use({ manualVerdict: false });

/** Freezes every running animation (including the view-transition pseudo-elements) at `ms`. */
async function freezeAt(page: Page, ms: number): Promise<number> {
  return page.evaluate((at) => {
    const all = document.getAnimations();
    for (const animation of all) {
      animation.pause();
      animation.currentTime = at;
    }
    return all.length;
  }, ms);
}

/** Records every value the `data-vt` marker takes (set for the length of a view transition). */
async function watchTransitions(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { mqTransitions: string[] }).mqTransitions = seen;
    new MutationObserver(() => {
      const value = document.documentElement.dataset["vt"];
      if (value) seen.push(value);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-vt"] });
  });
}

const seenTransitions = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { mqTransitions: string[] }).mqTransitions);

async function setAutoReturn(page: Page, seconds: number): Promise<void> {
  await openSettings(page, "game");
  await page.getByTestId("verdict-auto-return").selectOption(String(seconds));
  await page.getByRole("button", { name: "Готово" }).click();
}

async function openProjector(page: Page) {
  const [viewer] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Проектор" }).click(),
  ]);
  await viewer.waitForLoadState();
  return viewer;
}

test.describe("operator uses the whole window", () => {
  for (const size of [
    { width: 1280, height: 720 },
    { width: 1920, height: 1080 },
    { width: 390, height: 844 },
  ]) {
    test(`board and question fill ${size.width}x${size.height}`, async ({ page }) => {
      await page.setViewportSize(size);
      await startGame(page, { tile: "tile-0-1" });
      const stage = await page.getByTestId("question-stage").boundingBox();
      expect(stage?.width ?? 0).toBeGreaterThan(size.width * 0.85);
      await expectTouchClean(page);
      await page.screenshot({ path: `${SHOTS}/question-${size.width}x${size.height}.png` });
      if (size.width > 600) {
        await openProjector(page);
        await expect(page.getByTestId("host-cockpit")).toBeVisible();
        const cockpit = await page.getByTestId("host-cockpit").boundingBox();
        expect(cockpit?.width ?? 0).toBeGreaterThan(size.width * 0.85);
        await page.screenshot({ path: `${SHOTS}/cockpit-${size.width}x${size.height}.png` });
      }
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("board-grid")).toBeVisible();
      const grid = await page.getByTestId("board-grid").boundingBox();
      // Padding only: the grid spans the window instead of a centred 1560px column.
      expect(grid?.width ?? 0).toBeGreaterThan(size.width * 0.85);
      expect(grid?.x ?? 0).toBeLessThan(size.width * 0.08);
      // Both edges: nothing is centred in a narrower column (the right gap was the bug).
      expect((grid?.x ?? 0) + (grid?.width ?? 0)).toBeGreaterThan(size.width * 0.92);
      await page.screenshot({ path: `${SHOTS}/board-${size.width}x${size.height}.png` });
    });
  }
});

test.describe("transitions on", () => {
  test.use({ reducedMotion: "no-preference" });

  test("the audience window sees which tile opened and the verdict collapse back", async ({
    page,
  }) => {
    await startGame(page, { tile: "tile-0-0" });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await setAutoReturn(page, 0);
    const viewer = await openProjector(page);
    await expect(viewer.getByTestId("viewer-board")).toBeVisible();
    await watchTransitions(viewer);

    await page.getByTestId("tile-2-3").click();
    await expect(viewer.getByTestId("viewer-question")).toBeVisible();
    // A hero morph ran on the audience window, tile to question.
    expect(await seenTransitions(viewer)).toContain("hero");
    await viewer.screenshot({ path: `${SHOTS}/viewer-question.png` });

    // Mid-transition frame of the next morph, eyeballed from the screenshot.
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(viewer.getByTestId("verdict-screen")).toBeVisible();
    await expect(viewer.getByTestId("verdict-countdown")).toHaveCount(0);
    await freezeAt(viewer, 600);
    await viewer.screenshot({ path: `${SHOTS}/viewer-verdict.png` });
    await page.getByTestId("verdict-bar").getByRole("button", { name: "Дальше" }).click();
    await expect(viewer.getByTestId("viewer-board")).toBeVisible();
    // Tile out, verdict cross-fade(s) in between, and the verdict collapsing back into its tile.
    const seen = await seenTransitions(viewer);
    expect([seen[0], seen.at(-1)]).toEqual(["hero", "hero"]);
    await expect(viewer.locator("[style*='view-transition-name']")).toHaveCount(0);
  });

  test("the audience morph plays on every open and close, however fast the host goes", async ({
    page,
  }) => {
    await startGame(page, { tile: "tile-0-0" });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    const viewer = await openProjector(page);
    await expect(viewer.getByTestId("viewer-board")).toBeVisible();
    await watchTransitions(viewer);
    const tiles = ["tile-1-1", "tile-2-0", "tile-0-2", "tile-3-1", "tile-1-3", "tile-2-2"];
    for (const tile of tiles) {
      await page.getByTestId(tile).click();
      await expect(viewer.getByTestId("viewer-question")).toBeVisible();
      // Straight away: the timer starts while the morph is still pending.
      await page.keyboard.press("Escape");
      await expect(viewer.getByTestId("viewer-board")).toBeVisible();
    }
    const seen = await seenTransitions(viewer);
    expect(seen.filter((value) => value === "hero")).toHaveLength(tiles.length * 2);
    expect(seen).not.toContain("fade");
    await expect(viewer.locator("[style*='view-transition-name']")).toHaveCount(0);
  });

  test("the countdown bar drains and the verdict collapses back to the grid", async ({ page }) => {
    // The longest delay: the countdown must not fire while screenshots are taken.
    await openMenu(page);
    await setAutoReturn(page, 10);
    await startGame(page, { tile: "tile-0-1" });
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-wrong").click();
    await expect(page.locator(".verdict-countdown-track")).toBeVisible();
    // A frozen view transition would keep its overlay (and swallow clicks): let it end first.
    await page.waitForFunction(() => !document.documentElement.dataset["vt"]);
    await freezeAt(page, 2500);
    await page.screenshot({ path: `${SHOTS}/verdict-wrong-bar.png` });
    await watchTransitions(page);
    await page.getByRole("button", { name: "Дальше" }).click();
    await page.waitForFunction(() => document.documentElement.dataset["vt"] === "hero");
    await freezeAt(page, 140);
    await page.screenshot({ path: `${SHOTS}/verdict-collapse-mid.png` });
    await freezeAt(page, 5000);
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expect(page.getByTestId("verdict-screen")).toHaveCount(0);
  });

  test("focus follows each stage, the countdown is not a live region, axe and 44px stay clean", async ({
    page,
  }) => {
    await openMenu(page);
    await setAutoReturn(page, 0);
    await startGame(page, { tile: "tile-0-0" });
    const active = (): Promise<string> =>
      page.evaluate(() => document.activeElement?.closest("main")?.className ?? "none");
    const quiet = (): Promise<unknown> =>
      page.waitForFunction(() => !document.documentElement.dataset["vt"]);
    const axeClean = async (label: string): Promise<void> => {
      await quiet();
      await settled(page);
      const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      expect(results.violations.map((v) => `${label}: ${v.id}`)).toEqual([]);
      await expectTouchClean(page);
    };
    await expect.poll(active).toContain("question-screen");
    await axeClean("question");
    // The overlay lets a click through while the morph still plays: no waiting for it to end.
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await axeClean("verdict");
    await page.getByRole("button", { name: "Дальше" }).click();
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expect.poll(active).toContain("board-screen");
    await expect(page.locator("[inert]")).toHaveCount(0);
    await axeClean("board");

    // With a countdown the seconds are never announced tick by tick.
    await setAutoReturn(page, 10);
    await page.getByTestId("tile-1-0").click();
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    const live = await page
      .getByTestId("verdict-countdown")
      .evaluate((el) => el.closest("[aria-live]")?.getAttribute("aria-live"));
    expect(live).toBe("off");
  });

  test("core flow with real transitions: open, answer, verdict, grid, cancel, undo", async ({
    page,
  }) => {
    await openMenu(page);
    await setAutoReturn(page, 0);
    await startGame(page, { tile: "tile-0-1" });
    await page.keyboard.press("Space");
    await expect(page.getByTestId("answer-panel")).toBeVisible();
    await page.keyboard.press("1");
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expect(page.getByTestId("tile-0-1")).toBeDisabled();

    await page.getByTestId("tile-1-2").click();
    await expect(page.getByTestId("question-stage")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expect(page.getByTestId("tile-1-2")).toBeEnabled();

    await page.getByTestId("undo").click();
    await expect(page.getByTestId("tile-0-1")).toBeEnabled();
    await page.waitForFunction(() => !document.documentElement.dataset["vt"]);
    await expect(page.locator("[style*='view-transition-name']")).toHaveCount(0);
  });

  test("the tile origin is legible early in the morph (audience window)", async ({ page }) => {
    await startGame(page, { tile: "tile-0-0" });
    await page.keyboard.press("Escape");
    await setAutoReturn(page, 0);
    const viewer = await openProjector(page);
    await expect(viewer.getByTestId("viewer-board")).toBeVisible();
    await watchTransitions(viewer);
    await page.getByTestId("tile-3-2").click();
    await viewer.waitForFunction(() => document.documentElement.dataset["vt"] === "hero");
    await freezeAt(viewer, 50);
    await viewer.screenshot({ path: `${SHOTS}/viewer-morph-50ms.png` });
    await freezeAt(viewer, 5000);
  });

  test("grid to question morph frame, host window", async ({ page }) => {
    await startGame(page, { tile: "tile-0-0" });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await watchTransitions(page);
    await page.getByTestId("tile-1-2").click();
    await page.waitForFunction(() => document.documentElement.dataset["vt"] === "hero");
    await freezeAt(page, 140);
    await page.screenshot({ path: `${SHOTS}/host-morph-mid.png` });
    await freezeAt(page, 5000);
    await expect(page.getByTestId("question-stage")).toBeVisible();
  });
});

test.describe("verdict auto-return", () => {
  test("counts down, returns to the board, and undo still works", async ({ page }) => {
    await page.clock.install();
    await openMenu(page);
    await setAutoReturn(page, 3);
    await startGame(page, { tile: "tile-0-1" });
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await expect(page.getByTestId("verdict-countdown")).toContainText("3");
    await settled(page);
    await page.screenshot({ path: `${SHOTS}/verdict-countdown.png` });
    await page.clock.fastForward(2000);
    await expect(page.getByTestId("verdict-countdown")).toBeVisible();
    await page.clock.fastForward(1500);
    await expect(page.getByTestId("verdict-screen")).toHaveCount(0);
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await expect(page.getByTestId("tile-0-1")).toBeDisabled();
    await page.getByTestId("undo").click();
    await expect(page.getByTestId("tile-0-1")).toBeEnabled();
  });

  test("Stay here cancels it for good", async ({ page }) => {
    await page.clock.install();
    await openMenu(page);
    await setAutoReturn(page, 3);
    await startGame(page, { tile: "tile-0-1" });
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-wrong").click();
    await page.getByTestId("verdict-hold").click();
    await expect(page.getByTestId("verdict-held")).toBeVisible();
    await expect(page.getByTestId("verdict-hold")).toHaveAttribute("aria-disabled", "true");
    await page.clock.fastForward(20_000);
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    await page.getByRole("button", { name: "Дальше" }).click();
    await expect(page.getByTestId("board-grid")).toBeVisible();
  });

  test("off: the verdict waits for Next", async ({ page }) => {
    await page.clock.install();
    await openMenu(page);
    await setAutoReturn(page, 0);
    await startGame(page, { tile: "tile-0-1" });
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-countdown")).toHaveCount(0);
    await page.clock.fastForward(60_000);
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
  });

  test("two windows: both show the countdown, the audience follows the host back", async ({
    page,
  }) => {
    await page.clock.install();
    await openMenu(page);
    await setAutoReturn(page, 3);
    await startGame(page, { tile: "tile-0-1" });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    const viewer = await openProjector(page);
    await page.getByTestId("tile-0-1").click();
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-bar")).toBeVisible();
    await expect(viewer.getByTestId("verdict-countdown")).toBeVisible();
    await viewer.screenshot({ path: `${SHOTS}/viewer-verdict-countdown.png` });
    await page.clock.fastForward(3500);
    await expect(page.getByTestId("verdict-bar")).toHaveCount(0);
    await expect(viewer.getByTestId("viewer-board")).toBeVisible();
  });

  test("operator interaction wins: the host rail cancels the countdown", async ({ page }) => {
    await page.clock.install();
    await openMenu(page);
    await setAutoReturn(page, 3);
    await startGame(page, { tile: "tile-0-1" });
    await page.keyboard.press("Escape");
    const viewer = await openProjector(page);
    await page.getByTestId("tile-0-1").click();
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(viewer.getByTestId("verdict-countdown")).toBeVisible();
    await page
      .getByTestId("host-rail")
      .getByRole("button", { name: /Добавить 100/ })
      .first()
      .click();
    await expect(viewer.getByTestId("verdict-held")).toBeVisible();
    await page.clock.fastForward(30_000);
    await expect(page.getByTestId("verdict-bar")).toBeVisible();
    await expect(viewer.getByTestId("verdict-screen")).toBeVisible();
  });
});

test.describe("reduced motion", () => {
  test("no view transition runs and the stage is there at once", async ({ page }) => {
    await startGame(page, { tile: "tile-0-0" });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-grid")).toBeVisible();
    await watchTransitions(page);
    await page.getByTestId("tile-1-1").click();
    await expect(page.getByTestId("question-stage")).toBeVisible();
    await page.getByTestId("reveal-answer").click();
    await page.getByTestId("verdict-correct").click();
    await expect(page.getByTestId("verdict-screen")).toBeVisible();
    // The seconds stay, the draining bar does not.
    await expect(page.getByTestId("verdict-countdown")).toContainText("5");
    await expect(page.locator(".verdict-countdown-track")).toBeHidden();
    // No entrance delay either: the word and score are not held back at opacity 0.
    expect(
      await page.locator(".verdict-headline").evaluate((el) => getComputedStyle(el).animationDelay),
    ).toBe("0s");
    expect(await seenTransitions(page)).toEqual([]);
  });
});
