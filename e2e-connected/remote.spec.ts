import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, expectTouchClean, settled, startGame, test } from "../e2e/fixtures";
import {
  createRoom,
  inRoomPanel,
  joinDisplay,
  mintViewerCode,
  openConnect,
  openDevices,
  openRoomPanel,
  signedInAs,
  watchSockets,
} from "./helpers";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 720 };
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/** Demo quiz (ru), theme 0: q0 and q2 are choice questions (correct option A), q1 is text. */
const CHOICE = "remote-tile-0-0";
const CHOICE_2 = "remote-tile-0-2";

/**
 * The pages read their theme from the saved workspace, not from localStorage, so the light matrix
 * would silently run dark. Pin the document theme the way e2e/matrix.spec.ts does.
 */
async function paint(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate((mode) => {
    document.documentElement.dataset["theme"] = mode;
    document.documentElement.style.colorScheme = mode;
  }, theme);
  // Theme colours transition: wait for them to land so axe and screenshots see the final state.
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
}

async function phoneIn(
  browser: import("@playwright/test").Browser,
  viewport = PHONE,
  sub = `u${crypto.randomUUID()}`,
  theme?: "light" | "dark",
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport, locale: "ru-RU" });
  await signedInAs(ctx, sub);
  if (theme) {
    await ctx.addInitScript((mode) => localStorage.setItem("meowquiz:theme-mode", mode), theme);
  }
  return { ctx, page: await ctx.newPage() };
}

const axe = async (page: Page) => (
  await settled(page),
  (await new AxeBuilder({ page }).withTags(WCAG).analyze()).violations
);

test("choice question: arm, lock in, the pick and the correct option show only after the reveal", async ({
  browser,
}) => {
  const { ctx: phoneCtx, page: phone } = await phoneIn(browser);
  const tvCtx = await browser.newContext({ viewport: DESKTOP, locale: "ru-RU" });
  const tv = await tvCtx.newPage();
  const net = await watchSockets(tv);
  await createRoom(phone);
  await joinDisplay(tv, await mintViewerCode(phone));

  await phone.getByTestId(CHOICE).click();
  await expect(phone.getByTestId("remote-question")).toHaveText("Кто был первым космонавтом?");
  await expect(phone.getByTestId("remote-option-0")).toContainText("Юрий Гагарин");
  // Before the reveal nothing says which option is right, on the phone or on the display.
  await expect(phone.getByTestId("remote-option-correct")).toHaveCount(0);
  await expect(phone.locator(".remote-option.is-correct")).toHaveCount(0);
  await expect(tv.getByTestId("viewer-question")).toBeVisible();
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);
  expect(net.frames.join("\n")).not.toContain("correctOption");

  // One primary action: reveal, until an option is chosen; then it becomes "lock in".
  await expect(phone.getByTestId("remote-reveal")).toBeVisible();
  await phone.getByTestId("remote-option-1").click();
  await expect(phone.getByTestId("remote-option-1")).toHaveAttribute("aria-pressed", "true");
  await expect(phone.getByTestId("remote-lock")).toContainText("B");
  await expect(phone.getByTestId("remote-reveal")).toHaveCount(0);
  // Changing your mind before locking in costs nothing, and the display still knows nothing.
  await phone.getByTestId("remote-option-3").click();
  await expect(phone.getByTestId("remote-option-1")).toHaveAttribute("aria-pressed", "false");
  await expect(phone.getByTestId("remote-lock")).toContainText("D");
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);
  await phone.getByTestId("remote-option-1").click();

  await phone.getByTestId("remote-lock").click();
  // After: the picked wrong option and the correct one are both marked, in words and not colour alone.
  await expect(phone.getByTestId("remote-option-1")).toHaveClass(/is-wrong/);
  await expect(phone.getByTestId("remote-option-1")).toContainText("Выбрали");
  await expect(phone.getByTestId("remote-option-0")).toHaveClass(/is-correct/);
  await expect(phone.getByTestId("remote-option-0")).toContainText("Верный");
  await expect(
    phone.getByTestId("remote-option-0").getByTestId("remote-option-picked"),
  ).toHaveCount(0);
  await expect(
    phone.getByTestId("remote-option-1").getByTestId("remote-option-correct"),
  ).toHaveCount(0);
  await expect(phone.getByTestId("remote-result")).toContainText("неверно");
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(tv.getByTestId("viewer-option-0")).toHaveClass(/is-correct/);
  // One pick only: the options are locked, the verdict is the next step.
  await expect(phone.getByTestId("remote-option-2")).toBeDisabled();
  await expect(phone.getByTestId("remote-correct")).toBeVisible();
  await expect(phone.getByTestId("remote-wrong")).toBeVisible();
  await phone.getByTestId("remote-wrong").click();
  await expect(tv.getByTestId("viewer-root")).toHaveAttribute("data-stage", "verdict");
  await phone.getByTestId("remote-continue").click();
  await expect(phone.getByTestId("remote")).toHaveAttribute("data-stage", "board");

  // The right pick is called out too, and Correct scores it.
  await phone.getByTestId(CHOICE_2).click();
  await phone.getByTestId("remote-option-0").click();
  await phone.getByTestId("remote-lock").click();
  await expect(phone.getByTestId("remote-result")).toContainText("верно");
  await expect(phone.getByTestId("remote-option-0")).toHaveClass(/is-correct/);
  const pickedCorrect = phone.getByTestId("remote-option-0");
  await expect(pickedCorrect.getByTestId("remote-option-correct")).toBeVisible();
  await expect(pickedCorrect.getByTestId("remote-option-picked")).toBeVisible();
  await expect(
    pickedCorrect.getByTestId("remote-option-correct").locator(".visually-hidden"),
  ).toHaveText("Верный");
  await expect(
    pickedCorrect.getByTestId("remote-option-picked").locator(".visually-hidden"),
  ).toHaveText("Выбрали");
  await expect(pickedCorrect.locator(".ro-tag svg")).toHaveCount(2);
  await phone.emulateMedia({ forcedColors: "active" });
  for (const testId of ["remote-option-correct", "remote-option-picked"]) {
    const tag = pickedCorrect.getByTestId(testId);
    await expect(tag).toBeVisible();
    const stroke = await tag.locator("svg").evaluate((element) => getComputedStyle(element).stroke);
    expect(stroke).not.toBe("none");
    expect(stroke).not.toBe("rgba(0, 0, 0, 0)");
  }
  await phone.emulateMedia({ forcedColors: "none" });
  await phone.getByTestId("remote-correct").click();
  await expect(phone.getByTestId("remote-scores")).toContainText("300");

  await phoneCtx.close();
  await tvCtx.close();
});

test("the Room sheet opens and closes, and focus returns to its button", async ({ browser }) => {
  const { ctx, page } = await phoneIn(browser);
  await createRoom(page);
  const opener = page.getByTestId("remote-room-open");
  await opener.click();
  await expect(page.getByTestId("room-sheet")).toBeVisible();
  await expect(page.getByTestId("room-panel")).toBeVisible();
  expect(await axe(page)).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("room-sheet")).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.click();
  await page.getByTestId("sheet-close").click();
  await expect(page.getByTestId("room-sheet")).toBeHidden();
  await ctx.close();
});

test("a reload on /remote restores the live game", async ({ browser }) => {
  const { ctx, page } = await phoneIn(browser);
  await createRoom(page);
  await page.getByTestId(CHOICE).click();
  await expect(page.getByTestId("remote-question")).toBeVisible();
  await page.reload();
  expect(new URL(page.url()).pathname).toBe("/remote");
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("remote-question")).toHaveText("Кто был первым космонавтом?");
  // Leaving the controller asks first and says the room stays open; real URLs, no hash.
  await page.getByTestId("remote-menu").click();
  await expect(page.getByRole("alertdialog").or(page.getByRole("dialog"))).toContainText(
    "Комната не закроется",
  );
  await page.getByRole("button", { name: "Остаться" }).click();
  await expect(page.getByTestId("remote-question")).toBeVisible();
  await page.getByTestId("remote-menu").click();
  await page.getByRole("button", { name: "Выйти из пульта" }).click();
  await expect(page.getByTestId("start-game")).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/");
  // Browser Forward returns to the controller of the same, still open, room.
  await page.goForward();
  await expect(page.getByTestId("remote-question")).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/remote");
  await ctx.close();
});

test("/remote without a game on this device explains itself and leads somewhere", async ({
  browser,
}) => {
  const { ctx, page } = await phoneIn(browser);
  await page.goto("/remote");
  await expect(page.getByTestId("remote-setup")).toBeVisible();
  await expect(page.getByRole("heading")).toContainText("нет игры");
  expect(await axe(page)).toEqual([]);
  await page.getByTestId("remote-setup").click();
  await expect(page.getByTestId("connect-screen")).toBeVisible();
  await expect(page.getByTestId("connect-signin")).toBeVisible();
  await ctx.close();
});

test("the same account opens its running game on a second device with no code, and nothing is revoked", async ({
  browser,
}) => {
  // a fresh account: the list shows every game the account owns, and the suite shares one server
  const sub = `u${Date.now()}`;
  const a = await phoneIn(browser, PHONE, sub);
  const b = await phoneIn(browser, PHONE, sub);
  const other = await phoneIn(browser, PHONE, "bob");
  await createRoom(a.page);
  await a.page.getByTestId(CHOICE).click();

  await openConnect(b.page);
  await b.page.getByTestId("connect-signin").click();
  await b.page.getByTestId("connect-mine-join").click();
  await b.page.waitForURL("**/remote");
  await expect(b.page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  // It sees the game as it is, is not the operator (alice's first phone still is) and can take over.
  await expect(b.page.getByTestId("remote-question")).toBeVisible();
  await expect(b.page.getByTestId("connect-takeover")).toBeVisible();
  await expect(a.page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await expect(a.page.getByTestId("remote-reveal")).toBeVisible();
  await b.page.getByTestId("connect-takeover").click();
  await expect(b.page.getByTestId("remote-reveal")).toBeVisible();
  await expect(a.page.getByTestId("connect-takeover")).toBeVisible();
  // The second device runs the game only: no end, finish, release, mint or per-display controls.
  await inRoomPanel(b.page, async () => {
    for (const id of ["connect-end", "remote-finish", "connect-release", "connect-mint-viewer"]) {
      await expect(b.page.getByTestId(id)).toBeHidden();
    }
  });

  // Another account sees no game to open here.
  await openConnect(other.page);
  await other.page.getByTestId("connect-signin").click();
  await expect(other.page.getByTestId("connect-join-input")).toBeVisible();
  await expect(other.page.getByTestId("connect-mine")).toHaveCount(0);

  await a.ctx.close();
  await b.ctx.close();
  await other.ctx.close();
});

test("going online from a game in progress keeps scores, answered tiles and the open question", async ({
  browser,
}) => {
  const { ctx, page } = await phoneIn(browser, DESKTOP);
  await startGame(page, { teams: ["Альфа", "Бета"], tile: "tile-0-1" });
  await page.getByTestId("reveal-answer").click();
  await page.getByTestId("verdict-correct").click();
  await page.getByRole("button", { name: "Дальше" }).click();
  await page.getByTestId("tile-0-0").click();
  await expect(page.getByTestId("question-stage")).toBeVisible();

  await openDevices(page);
  await page.getByTestId("connect-signin").click();
  await expect(page.getByTestId("connect-upload-body")).toContainText("отвечено 1");
  await page.getByTestId("connect-upload").click();
  // The confirm states the cost: the timer stops and undo history is not carried.
  const confirm = page.getByRole("dialog", { name: "Продолжить эту игру онлайн?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Продолжить онлайн" }).click();
  await page.waitForURL("**/remote");
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await expect(page.getByTestId("remote-question")).toHaveText("Кто был первым космонавтом?");
  await expect(page.getByTestId("remote-scores")).toContainText("200");
  await page.getByTestId("remote-cancel").click();
  await expect(page.getByTestId("remote-tile-0-1")).toBeDisabled();
  await expect(page.getByTestId("remote-tile-0-0")).toBeEnabled();

  // The local save is now a checkpoint: no plain "resume", a banner offers the room or a fork.
  await page.goto("/");
  await expect(page.getByTestId("promotion-open")).toBeVisible();
  await expect(page.getByTestId("resume-game")).toHaveCount(0);
  await page.getByTestId("promotion-fork").click();
  await expect(page.getByTestId("promotion-open")).toHaveCount(0);
  await ctx.close();
});

test("a new game over a transferred save is an explicit fork that clears the record", async ({
  browser,
}) => {
  const { ctx, page } = await phoneIn(browser, DESKTOP, `fork${Date.now()}`);
  await startGame(page, { teams: ["Альфа", "Бета"], tile: "tile-0-0" });
  await openDevices(page);
  await page.getByTestId("connect-signin").click();
  await page.getByTestId("connect-upload").click();
  await page
    .getByRole("dialog", { name: "Продолжить эту игру онлайн?" })
    .getByRole("button", { name: "Продолжить онлайн" })
    .click();
  await page.waitForURL("**/remote");
  await page.goto("/");
  await expect(page.getByTestId("promotion-open")).toBeVisible();
  await page.getByTestId("start-game").click();
  await page
    .getByRole("dialog", { name: "Начать новую игру?" })
    .getByRole("button", { name: "Новая игра" })
    .click();
  await expect(page.getByTestId("promotion-open")).toHaveCount(0); // no stale banner
  await ctx.close();
});

test("a refused promotion keeps the original save: no banner, resume still offered", async ({
  browser,
}) => {
  const { ctx, page } = await phoneIn(browser, DESKTOP, `limit${Date.now()}`);
  for (let n = 0; n < 2; n += 1) {
    await createRoom(page);
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage))
        if (key.startsWith("meowquiz:room")) localStorage.removeItem(key);
    }); // this browser is free again
  }
  await page.goto("/");
  await startGame(page, { teams: ["Альфа", "Бета"], tile: "tile-0-0" });
  await openDevices(page);
  await page.getByTestId("connect-signin").click();
  await page.getByTestId("connect-upload").click();
  await page
    .getByRole("dialog", { name: "Продолжить эту игру онлайн?" })
    .getByRole("button", { name: "Продолжить онлайн" })
    .click();
  // ROOM_LIMIT, localized. Scoped to the panel: the menu banner behind the sheet can join the same
  // in-flight promotion (single-flight runPromotion) and show the identical note.
  await expect(page.getByTestId("online-panel").getByText("уже открыто две игры")).toBeVisible();
  await page.goto("/");
  await expect(page.getByTestId("promotion-retry")).toHaveCount(0);
  await expect(page.getByTestId("resume-game")).toBeVisible(); // the save survived and is editable
  await ctx.close();
});

test("the Online panel sign-out button signs out and brings the sign-in entry back", async ({
  browser,
}) => {
  const { ctx, page } = await phoneIn(browser, DESKTOP);
  await openConnect(page);
  await page.getByTestId("connect-signin").click();
  await page.getByTestId("connect-signout").click();
  await expect(page.getByTestId("connect-signin")).toBeVisible();
  await ctx.close();
});

test("disconnecting displays that are switched off works, for one and for all", async ({
  browser,
}) => {
  const { ctx, page } = await phoneIn(browser);
  // one browser profile per display: a paired display is remembered per profile
  const tvCtx = await browser.newContext();
  const tvCtx2 = await browser.newContext();
  await createRoom(page);
  const tv1 = await tvCtx.newPage();
  const tv2 = await tvCtx2.newPage();
  await joinDisplay(tv1, await mintViewerCode(page));
  await joinDisplay(tv2, await mintViewerCode(page));
  await tvCtx.close();
  await tvCtx2.close();
  await inRoomPanel(page, async () => {
    const rows = page.getByTestId("connect-display");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("не подключён", { timeout: 30_000 });
    await rows.first().getByTestId("connect-display-revoke").click();
    await page.locator("dialog.dialog[open]").locator("button").last().click();
    await expect(rows).toHaveCount(1);
    await page.getByTestId("connect-revoke-all").click();
    await page.locator("dialog.dialog[open]").locator("button").last().click();
    await expect(rows).toHaveCount(0);
    await expect(page.getByText("Действие не выполнено")).toHaveCount(0);
  });
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await ctx.close();
});

for (const theme of ["dark", "light"] as const) {
  for (const [name, viewport] of [
    ["phone", PHONE],
    ["desktop", DESKTOP],
  ] as const) {
    test(`quality: ${name} ${theme}: axe clean, no overflow, 44px targets on every stage`, async ({
      browser,
    }) => {
      const { ctx, page } = await phoneIn(browser, viewport, undefined, theme);
      await createRoom(page);
      const check = async (): Promise<void> => {
        await paint(page, theme);
        expect(await axe(page)).toEqual([]);
        await expectTouchClean(page);
      };
      await check(); // board
      await page.getByTestId(CHOICE).click();
      await expect(page.getByTestId("remote-question")).toBeVisible();
      await check(); // question, choice
      await page.getByTestId("remote-option-1").click();
      await check(); // armed
      await page.getByTestId("remote-lock").click();
      await check(); // revealed, pick shown
      await page.getByTestId("remote-correct").click();
      await expect(page.getByTestId("remote-verdict")).toBeVisible();
      await check(); // verdict
      if (name === "phone") {
        await openRoomPanel(page);
        await check(); // the Room sheet
      }
      await ctx.close();
    });
  }
}

// Screenshots of every state, for the PR (not committed): MQ_SHOTS=/var/tmp/mq-shots/remote-ux
const SHOTS = process.env["MQ_SHOTS"];
test.describe("screenshots", () => {
  test.skip(!SHOTS, "set MQ_SHOTS to capture");
  for (const [name, viewport] of [
    ["390x844", PHONE],
    ["1280x720", DESKTOP],
  ] as const) {
    for (const theme of ["dark", "light"] as const) {
      test(`shots ${name} ${theme}`, async ({ browser }) => {
        const dir = `${SHOTS ?? ""}`;
        mkdirSync(dir, { recursive: true });
        const { ctx, page } = await phoneIn(browser, viewport, undefined, theme);
        const tvCtx = await browser.newContext({ viewport: DESKTOP, locale: "ru-RU" });
        const tv = await tvCtx.newPage();
        const shot = async (label: string): Promise<void> => {
          await settled(page);
          await paint(page, theme);
          await page.screenshot({ path: `${dir}/${name}-${theme}-${label}.png` });
        };
        await page.goto("/remote");
        await expect(page.getByTestId("remote-setup")).toBeVisible();
        await shot("1-no-game");
        await openConnect(page);
        await shot("1b-devices-signed-out");
        await page.getByTestId("connect-signin").click();
        await expect(page.getByTestId("connect-upload")).toBeVisible();
        await shot("1c-devices-signed-in");
        await page.goto("/");
        await expect(page.getByTestId("start-game")).toBeEnabled();
        await page.getByTestId("start-game").click();
        await page.getByTestId("start-quiz").click();
        await page.getByTestId("tile-0-1").click();
        await openDevices(page);
        await shot("1d-devices-in-game");
        await createRoom(page);
        await shot("2-board");
        await joinDisplay(tv, await mintViewerCode(page));
        await openRoomPanel(page);
        await shot("3-room");
        if (name === "390x844") await page.getByTestId("sheet-close").click();
        await page.getByTestId(CHOICE).click();
        await expect(page.getByTestId("remote-question")).toBeVisible();
        await shot("4-question");
        await page.getByTestId("remote-option-1").click();
        await shot("5-armed");
        await page.getByTestId("remote-lock").click();
        await shot("6-revealed-pick");
        await page.getByTestId("remote-correct").click();
        await expect(page.getByTestId("remote-verdict")).toBeVisible();
        await shot("7-verdict");
        await ctx.close();
        await tvCtx.close();
      });
    }
  }
});
