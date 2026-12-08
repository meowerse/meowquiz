import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "../e2e/fixtures";
import { createRoom, joinDisplay, mintViewerCode, signedInAs, watchSockets } from "./helpers";

// Demo quiz (ru): theme 0 / question 1 is the text question "1453".
const ANSWER = "1453";
const TILE = "remote-tile-0-1";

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
  await signedInAs(phoneCtx, "alice");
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
  await expect(phone.getByTestId("connect-display")).toHaveCount(1);

  // Open a question on the phone: the TV shows the question, never the answer.
  await phone.getByTestId(TILE).click();
  await expect(tv.getByTestId("viewer-question")).toBeVisible();
  await expect(tv.getByTestId("viewer-answer")).toHaveCount(0);
  await expect(phone.getByTestId("remote-answer")).toHaveText(ANSWER);
  expect(tvNet.frames.join("\n")).not.toContain(ANSWER);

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
  await signedInAs(phoneCtx, "alice");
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
  expect(net2.frames.join("\n")).not.toContain(ANSWER);
  await expect(phone.getByTestId("connect-display")).toHaveCount(2);

  await phone.getByTestId("remote-reveal").click();
  await expect(tv1.getByTestId("viewer-answer")).toContainText(ANSWER);
  await expect(tv2.getByTestId("viewer-answer")).toContainText(ANSWER);

  await phoneCtx.close();
  await tv1Ctx.close();
  await tv2Ctx.close();
});
