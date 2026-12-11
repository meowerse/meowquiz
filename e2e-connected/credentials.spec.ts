import type { Page } from "@playwright/test";
import { expect, test } from "../e2e/fixtures";
import { createRoom, signedInAs } from "./helpers";

// Device credentials are one record per room (`meowquiz:room:<roomId>`): a second game never
// overwrites the first, and the old single `meowquiz:room` key is moved once, without loss.
const keys = (page: Page): Promise<string[]> =>
  page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("meowquiz:room")));

test("two stored rooms live side by side; the picker switches between them", async ({
  browser,
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "ru-RU" });
  await signedInAs(ctx, `u${crypto.randomUUID()}`);
  const page = await ctx.newPage();
  await createRoom(page);
  const [first] = await keys(page);
  expect(first).toMatch(/^meowquiz:room:.+/);

  // Another game opened on this browser (older record, same account): it must not replace the first.
  const sub = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) ?? "{}").sub,
    first,
  );
  await page.evaluate((account) => {
    localStorage.setItem(
      "meowquiz:room:GONE",
      JSON.stringify({ roomId: "GONE", deviceId: "d", token: "t", createdAt: 1, sub: account }),
    );
  }, sub as string);
  await page.goto("/remote");
  await expect(page.getByTestId("remote-room-pick")).toBeVisible();
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live"); // newest = the real room

  await page.getByTestId("remote-room-pick").selectOption("GONE");
  await expect(page.getByTestId("remote-room-pick")).toHaveValue("GONE");
  await page
    .getByTestId("remote-room-pick")
    .selectOption(first?.replace("meowquiz:room:", "") ?? "");
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  expect((await keys(page)).toSorted()).toEqual([first as string, "meowquiz:room:GONE"].toSorted()); // neither replaced
  await ctx.close();
});

test("a slow session answer does not hide the account's own rooms: /remote waits, then opens the game", async ({
  browser,
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "ru-RU" });
  await signedInAs(ctx, `u${crypto.randomUUID()}`);
  const page = await ctx.newPage();
  await createRoom(page);
  // The session resolves only after the page has rendered once (the late-session ordering).
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  await page.route("**/api/auth/session", async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto("/remote");
  await expect(page.getByTestId("remote-page")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("remote-setup")).toHaveCount(0); // not the "no game" screen
  release();
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await ctx.close();
});

test("the old single meowquiz:room key is read once and moved, and its room opens", async ({
  browser,
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "ru-RU" });
  await signedInAs(ctx, `u${crypto.randomUUID()}`);
  const page = await ctx.newPage();
  await createRoom(page);
  const [key] = await keys(page);
  await page.evaluate((k) => {
    const value = localStorage.getItem(k) ?? "";
    localStorage.removeItem(k);
    localStorage.setItem("meowquiz:room", value); // what an older build left behind
  }, key as string);
  await page.goto("/remote");
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  expect(await keys(page)).toEqual([key as string]); // moved, old key gone, nothing lost
  await ctx.close();
});
