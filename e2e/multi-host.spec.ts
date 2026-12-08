import { expect, startGame, test } from "./fixtures";

test("a second operator tab is refused and cannot touch the live projector", async ({
  page,
  context,
}) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  const snapshotOf = (): Promise<{ epoch: string; seq: number }> =>
    viewer.evaluate(() => JSON.parse(localStorage.getItem("meowquiz:session-snapshot") ?? "{}"));
  const { epoch, seq } = await snapshotOf();

  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByTestId("host-other-tab")).toContainText("Уже открыто в другой вкладке");
  await expect(second.getByTestId("start-game")).toHaveCount(0);

  // Past a heartbeat: a second HostLink would have written its own epoch.
  await expect.poll(async () => (await snapshotOf()).seq, { timeout: 8000 }).toBeGreaterThan(seq);
  expect((await snapshotOf()).epoch).toBe(epoch);
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  await page.getByTestId("reveal-answer").click();
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");

  // Closing the first tab promotes the waiting one.
  await page.close();
  await expect(second.getByTestId("start-game")).toBeEnabled();
});

test("viewer pings not addressed to this host never open the answer cockpit", async ({ page }) => {
  await startGame(page);
  await expect(page.getByTestId("host-cockpit")).toHaveCount(0);
  await page.evaluate(() => {
    const channel = new BroadcastChannel("meowquiz-session");
    const ping = { type: "viewer-ping", version: 4 };
    const send = (message: object): void => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no targetOrigin
      channel.postMessage(message);
    };
    setInterval(() => {
      send(ping);
      send({ ...ping, hostId: "another-host" });
    }, 300);
  });
  const seqOf = (): Promise<number> =>
    page.evaluate(() => JSON.parse(localStorage.getItem("meowquiz:session-snapshot") ?? "{}").seq);
  const seq = await seqOf();
  await expect.poll(seqOf, { timeout: 8000 }).toBeGreaterThan(seq + 1);
  await expect(page.getByTestId("host-cockpit")).toHaveCount(0);
});
