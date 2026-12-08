import { expect, openMenu, test } from "./fixtures";

// Default build has VITE_MQ_CONNECTED unset: the offline guard in fixtures also fails any
// non-localhost request, and the test below fails any /api/rooms or auth call.
test("connected mode is off: no connect entry, #join and #connect are ignored", async ({
  page,
}) => {
  const calls: string[] = [];
  page.on("request", (r) => {
    if (/\/api\/rooms|auth\.alxnko\.dev/.test(r.url())) calls.push(r.url());
  });
  await openMenu(page);
  await expect(page.getByTestId("start-game")).toBeVisible();
  await expect(page.getByTestId("connect-open")).toHaveCount(0);

  for (const hash of ["#join=ABCD2345", "#connect"]) {
    await page.goto(`/viewer${hash}`);
    await expect(page.getByTestId("viewer-waiting")).toBeVisible();
    await expect(page.getByTestId("viewer-connect-room")).toHaveCount(0);
  }
  // A previous pairing in this browser must not turn the projector into a connected display.
  await page.evaluate(() => localStorage.setItem("meowquiz:display", "{}"));
  await page.goto("/viewer");
  await expect(page.getByTestId("viewer-waiting")).toBeVisible();
  expect(calls).toEqual([]);
});
