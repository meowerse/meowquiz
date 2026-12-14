import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  as,
  closePanel,
  cloudView,
  createQuiz,
  newProfile,
  openPanel,
  signIn,
  syncNow,
  titles,
  watchErrors,
} from "./helpers";

// Durable sign-out (A2, Addendum 7), through the real shell wiring against the real BFF: the marker
// is persisted before the logout request leaves, and the next boot honours it before the cookie.
const LOGOUT = "**/api/auth/logout";
const SESSION = "**/api/auth/session";

async function sessionStatus(page: Page): Promise<number> {
  return (await page.request.get("/api/auth/session")).status(); // the cookie's truth, not the UI's
}

/** The library panel's sign-out for a clean account (nothing unsynced). */
async function signOutViaPanel(page: Page): Promise<void> {
  await openPanel(page);
  await page.getByTestId("library-signout").click();
  await page.getByTestId("signout-confirm").click();
}

async function signedOutUi(page: Page): Promise<void> {
  await expect(page.getByTestId("library-signin")).toBeVisible();
  await expect(page.getByTestId("quiz-location")).toHaveCount(0);
}

/** Opens the Online panel (Devices sheet) in a build with the connected entry points. */
async function openOnline(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Устройства" }).click();
  await expect(page.getByTestId("online-panel")).toBeVisible();
}

async function start(
  browser: Parameters<typeof newProfile>[0],
  sub: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const profile = await newProfile(browser);
  watchErrors(profile.page, []);
  await profile.page.goto("/?preview=1"); // sign-in entry points are shown to this browser (preview phase)
  await signIn(profile.page, sub);
  return profile;
}

for (const entry of ["library panel", "Online panel"] as const) {
  test(`closing the tab right after confirming sign-out (${entry}) still signs out on the next boot`, async ({
    browser,
  }) => {
    const { context, page } = await start(browser, "alice");
    await page.request.get("/__e2e/drop-logout?on=1"); // the logout never takes effect on the server
    await context.route(LOGOUT, () => undefined); // and the page cannot see its answer
    const sent = page.waitForRequest(LOGOUT);
    if (entry === "library panel") await signOutViaPanel(page);
    else {
      await openOnline(page);
      await page.getByTestId("connect-signout").click();
      await page.getByTestId("signout-confirm").click();
    }
    await sent;
    await page.close();
    await context.unroute(LOGOUT);
    expect(await sessionStatus(context.pages()[0] ?? (await context.newPage()))).toBe(200); // cookie still alive

    const next = await context.newPage();
    await next.goto("/");
    await signedOutUi(next); // the live cookie unlocked nothing (the server still drops the logout)
    await next.request.get("/__e2e/drop-logout?on=0"); // the server is back
    await next.reload();
    await signedOutUi(next);
    await expect.poll(() => sessionStatus(next)).toBe(401); // and the boot finished the logout
    await context.close();
  });
}

for (const failure of ["offline", "server error"] as const) {
  test(`sign-out while ${failure}: locked at once, still locked after reloads, finished when the server answers`, async ({
    browser,
  }) => {
    const { context, page } = await start(browser, "alice");
    await context.route(LOGOUT, (route) =>
      failure === "offline" ? route.abort() : route.fulfill({ status: 503, body: "{}" }),
    );
    await context.route(SESSION, (route) =>
      failure === "offline" ? route.abort() : route.continue(),
    );
    await signOutViaPanel(page);
    await signedOutUi(page);
    expect(await sessionStatus(page)).toBe(200); // the server session is still alive

    await page.reload();
    await signedOutUi(page); // a live cookie, a failed logout: still signed out

    await context.unroute(LOGOUT);
    await context.unroute(SESSION);
    await page.reload();
    await signedOutUi(page);
    await expect.poll(() => sessionStatus(page)).toBe(401); // recovered: the queued logout went out
    await context.close();
  });
}

test("two tabs of one account: the tab that takes over after a sign-out sees it signed out", async ({
  browser,
}) => {
  const { context, page: first } = await start(browser, "alice");
  const second = await context.newPage();
  await second.goto("/"); // not the host tab: it does not run the library
  await signOutViaPanel(first);
  await signedOutUi(first);
  await first.close();
  await second.reload(); // now the host
  await signedOutUi(second);
  await expect.poll(() => sessionStatus(second)).toBe(401);
  await context.close();
});

test("another account signing in while the previous logout is pending: refused until the logout is confirmed, then no old data", async ({
  browser,
}) => {
  const { context, page } = await start(browser, "alice");
  await createQuiz(page, "Облако алисы", "вопрос");
  await openPanel(page);
  await page.getByTestId("library-panel").getByLabel("Облако алисы").check();
  await page.getByTestId("library-import").click();
  await expect(page.getByText("Добавлено в облако", { exact: false })).toBeVisible();
  await closePanel(page);
  await syncNow(page);

  await context.route(LOGOUT, (route) => route.fulfill({ status: 503, body: "{}" }));
  await signOutViaPanel(page);
  await signedOutUi(page);
  await as(page, "bob");
  await page.getByTestId("library-signin").click();
  await expect(page.getByText("Выход ещё не подтверждён сервером", { exact: false })).toBeVisible();
  expect(await sessionStatus(page)).toBe(200); // alice's cookie is untouched, bob never signed in
  expect(new URL(page.url()).pathname).toBe("/");

  await context.unroute(LOGOUT);
  await page.getByTestId("library-signin").click();
  await expect(page.getByTestId("quiz-location")).toBeVisible();
  expect(
    ((await (await page.request.get("/api/auth/session")).json()) as { sub: string }).sub,
  ).toBe("bob");
  await cloudView(page);
  expect((await titles(page)).join("|")).not.toContain("алисы");
  await context.close();
});

test("a session request that completes after the sign-out does not bring the account back", async ({
  browser,
}) => {
  const { context, page } = await start(browser, "alice");
  // The Online panel asks the server who is signed in; hold that answer until the sign-out is done.
  const release = Promise.withResolvers<void>();
  await context.route(SESSION, async (route) => {
    const response = await route.fetch(); // the real answer: alice, signed in
    await release.promise;
    await route.fulfill({ response });
  });
  const asked = page.waitForRequest(SESSION);
  await page.getByRole("button", { name: "Устройства" }).click();
  await asked; // the answer is now in flight
  await page.keyboard.press("Escape");
  await signOutViaPanel(page);
  await signedOutUi(page);
  await expect.poll(() => sessionStatus(page)).toBe(401);
  release.resolve();

  await openOnline(page);
  await expect(page.getByTestId("connect-signin")).toBeVisible(); // not the signed-in Online panel
  await expect(page.getByTestId("connect-signout")).toHaveCount(0);
  await context.close();
});
