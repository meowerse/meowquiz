import AxeBuilder from "@axe-core/playwright";
import { expect, startGame, test } from "../e2e/fixtures";
import {
  createRoom,
  inRoomPanel,
  joinDisplay,
  leakedAnswer,
  mintViewerCode,
  openConnect,
  openDevices,
  openRoomPanel,
  signedInAs,
  watchSockets,
} from "./helpers";

// The rooms registry allows 2 active rooms per account and the worker is shared by every test:
// a fresh account per test keeps each test independent of the ones before it.
const uniqueSub = (name: string) => `${name}-${crypto.randomUUID()}`;

// Demo quiz (ru): theme 0 / question 1 is the text question "1453".
const ANSWER = "1453";
const TILE = "remote-tile-0-1";

test("wire leak predicate ignores timestamps and catches a real answer string", () => {
  expect(leakedAnswer(['{"t":"snapshot","serverNow":1797418145388}'], ANSWER)).toEqual([]);
  expect(leakedAnswer(['{"t":"snapshot","view":{"answer":"1453"}}'], ANSWER)).toEqual([
    expect.stringContaining("view.answer"),
  ]);
});

test("phone operator + TV viewer: pairing needs a display-side confirm, answers appear only after reveal", async ({
  browser,
}) => {
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: "ru-RU",
  });
  const tvCtx = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    locale: "ru-RU",
  });
  await signedInAs(phoneCtx, uniqueSub("alice"));
  const phone = await phoneCtx.newPage();
  const tv = await tvCtx.newPage();
  const tvNet = await watchSockets(tv);

  await createRoom(phone);
  // a11y of the host screen with a live room
  expect(
    (
      await new AxeBuilder({ page: phone })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze()
    ).violations,
  ).toEqual([]);
  const code = await mintViewerCode(phone);

  // The display names the game and the host and does NOT attach before the user confirms.
  await tv.goto(`/viewer#join=${code}`);
  await expect(tv.getByTestId("display-confirm")).toBeVisible();
  await expect(tv.getByTestId("display-confirm-game")).toContainText("Демо-набор");
  expect(tvNet.opened()).toBe(0);
  expect(
    (
      await new AxeBuilder({ page: tv })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze()
    ).violations,
  ).toEqual([]);
  // the code never stays in the address bar
  expect(tv.url()).not.toContain(code);
  await tv.getByTestId("display-confirm-join").click();
  await expect(tv.getByTestId("viewer-root")).toHaveAttribute("data-stage", "board");
  expect(tvNet.opened()).toBe(1);
  await inRoomPanel(phone, () => expect(phone.getByTestId("connect-display")).toHaveCount(1));

  // Open a question on the phone: the TV shows the question, never the answer.
  await phone.getByTestId(TILE).click();
  await expect(tv.getByTestId("viewer-question")).toBeVisible();
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(phone.getByTestId("remote-answer")).toHaveText(ANSWER);
  expect(leakedAnswer(tvNet.frames, ANSWER)).toEqual([]);

  // Reveal, then award: the TV shows the answer and then the verdict.
  await phone.getByTestId("remote-reveal").click();
  await expect(tv.getByTestId("viewer-answer")).toContainText(ANSWER);
  await phone.getByTestId("remote-correct").click();
  await expect(tv.getByTestId("viewer-root")).toHaveAttribute("data-stage", "verdict");
  await phone.getByTestId("remote-continue").click();
  await expect(tv.getByTestId("viewer-root")).toHaveAttribute("data-stage", "board");
  await expect(tv.getByText(ANSWER)).toHaveCount(0);

  await phoneCtx.close();
  await tvCtx.close();
});

test("a second display joins midway and never sees an unrevealed answer", async ({ browser }) => {
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tv1Ctx = await browser.newContext();
  const tv2Ctx = await browser.newContext();
  await signedInAs(phoneCtx, uniqueSub("alice"));
  const phone = await phoneCtx.newPage();
  const tv1 = await tv1Ctx.newPage();
  const tv2 = await tv2Ctx.newPage();
  const net2 = await watchSockets(tv2);

  await createRoom(phone);
  await joinDisplay(tv1, await mintViewerCode(phone));
  await phone.getByTestId(TILE).click();
  await expect(tv1.getByTestId("viewer-question")).toBeVisible();

  // Second display joins while the question is open and unrevealed.
  await joinDisplay(tv2, await mintViewerCode(phone));
  await expect(tv2.getByTestId("viewer-question")).toBeVisible();
  await expect(tv2.getByTestId("viewer-answer")).toHaveCount(0);
  expect(leakedAnswer(net2.frames, ANSWER)).toEqual([]);
  await inRoomPanel(phone, () => expect(phone.getByTestId("connect-display")).toHaveCount(2));

  await phone.getByTestId("remote-reveal").click();
  await expect(tv1.getByTestId("viewer-answer")).toContainText(ANSWER);
  await expect(tv2.getByTestId("viewer-answer")).toContainText(ANSWER);

  await phoneCtx.close();
  await tv1Ctx.close();
  await tv2Ctx.close();
});

test("connection loss shows a stale banner, recovers on its own and never leaks the answer", async ({
  browser,
}) => {
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tvCtx = await browser.newContext();
  await signedInAs(phoneCtx, uniqueSub("alice"));
  const phone = await phoneCtx.newPage();
  const tv = await tvCtx.newPage();
  const net = await watchSockets(tv);

  await createRoom(phone);
  await joinDisplay(tv, await mintViewerCode(phone));
  await expect(tv.getByTestId("viewer-stale")).toHaveCount(0);

  net.block(true);
  net.drop();
  await expect(tv.getByTestId("viewer-stale")).toBeVisible();
  // The host moves on while the display is offline.
  await phone.getByTestId(TILE).click();
  await expect(tv.getByTestId("viewer-stale")).toBeVisible();
  const before = net.frames.length;

  net.block(false);
  await expect(tv.getByTestId("viewer-question")).toBeVisible({ timeout: 40_000 });
  await expect(tv.getByTestId("viewer-stale")).toHaveCount(0);
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);
  expect(leakedAnswer(net.frames.slice(before), ANSWER)).toEqual([]);

  await phoneCtx.close();
  await tvCtx.close();
});

test("transfer of control: the old operator is rejected, the new one drives the display", async ({
  browser,
}) => {
  const aliceCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const bobCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tvCtx = await browser.newContext();
  await signedInAs(aliceCtx, uniqueSub("alice"));
  await signedInAs(bobCtx, uniqueSub("bob"));
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();
  const tv = await tvCtx.newPage();

  await createRoom(alice);
  await joinDisplay(tv, await mintViewerCode(alice));
  const invite = await inRoomPanel(alice, async () => {
    await alice.getByTestId("connect-mint-privileged").click();
    return (await alice.getByTestId("connect-invite").locator(".display-code").textContent()) ?? "";
  });

  await openConnect(bob);
  const mine = bob.waitForResponse("**/api/rooms/mine");
  await bob.getByTestId("connect-signin").click();
  await mine;
  await bob.getByTestId("connect-join-input").fill(invite);
  await bob.getByTestId("connect-join-go").click();
  await bob.waitForURL("**/remote");
  await expect(bob.getByTestId("connect-link")).toHaveAttribute("data-state", "live");

  // A co-host may only take over once the operator lets go (the owner could take it any time).
  await inRoomPanel(alice, async () => {
    await expect(alice.getByTestId("connect-release")).toBeVisible();
    await alice.getByTestId("connect-release").click();
  });
  await expect(alice.getByTestId("connect-takeover")).toBeVisible();
  await bob.getByTestId("connect-takeover").click();
  await inRoomPanel(bob, () => expect(bob.getByTestId("connect-release")).toBeVisible());
  await expect(alice.getByTestId("connect-takeover")).toBeVisible();
  // Alice's remote is read-only now: she cannot open a question.
  await expect(alice.getByTestId(TILE)).toBeDisabled();

  await bob.getByTestId(TILE).click();
  await expect(tv.getByTestId("viewer-question")).toBeVisible();
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);

  await aliceCtx.close();
  await bobCtx.close();
  await tvCtx.close();
});

test("closing the room invalidates the display's credentials", async ({ browser }) => {
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tvCtx = await browser.newContext();
  await signedInAs(phoneCtx, uniqueSub("alice"));
  const phone = await phoneCtx.newPage();
  const tv = await tvCtx.newPage();

  await createRoom(phone);
  await joinDisplay(tv, await mintViewerCode(phone));
  await openRoomPanel(phone);
  await phone.getByTestId("connect-end").click();
  // the confirm dialog, not the Room sheet underneath it
  await phone.locator("dialog.dialog[open]").locator("button").last().click();
  await expect(tv.getByTestId("display-ended")).toBeVisible();
  await expect(phone.getByTestId("connect-ended")).toBeVisible();

  // A reload must not bring the display back: the stored credentials are dead.
  await tv.reload();
  await expect(tv.getByTestId("viewer-root")).toHaveCount(0);

  await phoneCtx.close();
  await tvCtx.close();
});

test("offline standalone never touches the network and works without an account", async ({
  page,
}) => {
  const calls: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) calls.push(request.url());
  });
  await page.goto("/");
  await startGame(page, { teams: ["Альфа", "Бета"] });
  await page.getByRole("button", { name: "К полю" }).click();
  await expect(page.getByTestId("board-grid")).toBeVisible();
  expect(calls).toEqual([]);
});

test("a display paired in this browser never replaces the local projector", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await signedInAs(ctx, uniqueSub("alice"));
  const phone = await ctx.newPage();
  const tv = await ctx.newPage();
  await createRoom(phone);
  await joinDisplay(tv, await mintViewerCode(phone));
  expect(await tv.evaluate(() => localStorage.getItem("meowquiz:display"))).not.toBeNull();
  await tv.close();
  await phone.close(); // only one tab may host

  // Same browser, same storage: a plain local game and its Projector window.
  const sockets: string[] = [];
  ctx.on("websocket", (ws) => sockets.push(ws.url()));
  const host = await ctx.newPage();
  await startGame(host, { tile: "tile-0-1" });
  await openDevices(host);
  const [projector] = await Promise.all([
    host.waitForEvent("popup"),
    host.getByTestId("devices-projector").click(),
  ]);
  await projector.waitForLoadState();
  await expect(projector.getByTestId("viewer-question")).toBeVisible();
  await expect(projector.getByTestId("display-confirm")).toHaveCount(0);
  expect(sockets).toEqual([]);
  expect(await projector.evaluate(() => window.name)).toBe("meowquiz-viewer");

  await ctx.close();
});

test("the verdict returns to the board on its own on the room clock, and Stay here cancels it", async ({
  browser,
}) => {
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tvCtx = await browser.newContext();
  await signedInAs(phoneCtx, uniqueSub("alice"));
  const phone = await phoneCtx.newPage();
  const tv = await tvCtx.newPage();

  await createRoom(phone);
  await joinDisplay(tv, await mintViewerCode(phone));
  await phone.getByTestId(TILE).click();
  await phone.getByTestId("remote-reveal").click();
  await phone.getByTestId("remote-correct").click();
  await expect(tv.getByTestId("verdict-countdown")).toBeVisible();
  // Nobody pressed Next: the countdown (settings default, 5 s) ends it on the display and the phone.
  await expect(tv.getByTestId("viewer-board")).toBeVisible({ timeout: 15_000 });
  await expect(phone.getByTestId("remote")).toHaveAttribute("data-stage", "board");
  // Undo outlives the verdict: the board keeps it.
  await inRoomPanel(phone, () => phone.getByTestId("remote-undo").click());
  await expect(phone.getByTestId(TILE)).toBeEnabled();
  await phone.getByTestId(TILE).click();
  await phone.getByTestId("remote-reveal").click();
  await phone.getByTestId("remote-correct").click();
  await expect(tv.getByTestId("verdict-countdown")).toBeVisible();
  await expect(tv.getByTestId("viewer-board")).toBeVisible({ timeout: 15_000 });

  await phone.getByTestId("remote-tile-0-2").click();
  await phone.getByTestId("remote-option-0").click();
  await phone.getByTestId("remote-lock").click();
  await phone.getByTestId("remote-correct").click();
  await expect(tv.getByTestId("verdict-countdown")).toBeVisible();
  await phone.getByTestId("remote-hold").click();
  await expect(tv.getByTestId("verdict-held")).toBeVisible();
  await expect(tv.getByTestId("verdict-screen")).toBeVisible();
  await phone.getByTestId("remote-continue").click();
  await expect(tv.getByTestId("viewer-board")).toBeVisible();

  await phoneCtx.close();
  await tvCtx.close();
});
