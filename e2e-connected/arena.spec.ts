import { test, expect, type Page } from "@playwright/test";
import { signedInAs } from "./helpers";

function observe(page: Page) {
  const messages: string[] = [];
  page.on("websocket", (ws) =>
    ws.on("framereceived", ({ payload }) => messages.push(String(payload))),
  );
  return messages;
}

test("Arena keeps the host, a phone and the projector separate through reconnect and results", async ({
  page: host,
  browser,
  context,
}) => {
  await signedInAs(context, "arena-host");
  const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, locale: "en-US" });
  const projector = await context.newPage();
  const publicFrames = observe(projector);
  const playerFrames = observe(phone);
  try {
    await host.goto("/");
    await host.getByTestId("arena-host").click();
    await expect(host).toHaveURL(/\/arena\?host=1$/);
    await host.getByTestId("arena-sign-in").click();
    await host.getByTestId("arena-create").click();
    const code = host.getByTestId("arena-code");
    await expect(code).toHaveText(/^[A-Za-z0-9]{8}$/);
    const invitation = await code.innerText();
    const viewerUrl = await host.getByTestId("arena-viewer").getAttribute("href");
    if (!viewerUrl) throw Error("missing viewer invitation");
    await projector.goto(viewerUrl);
    await expect(projector.getByTestId("arena-code")).toHaveText(invitation);
    await phone.goto("/");
    await phone.getByTestId("arena-enter").click();
    await phone.getByTestId("arena-join-code").fill(invitation);
    await phone.getByTestId("arena-join").click();
    await phone.getByTestId("arena-name").fill("SilverFox");
    await phone.getByTestId("arena-rename").click();
    await expect(projector.getByText("SilverFox", { exact: true })).toBeVisible();
    await host.getByTestId("arena-start").click();
    await expect(projector.getByTestId("arena-question")).toBeVisible();
    await expect(projector.getByTestId("arena-option-0")).toHaveCount(0);
    await phone.getByTestId("arena-option-0").click();
    await expect(phone.getByTestId("arena-stored")).toBeVisible();
    await phone.reload();
    await expect(phone.getByTestId("arena-stored")).toBeVisible();
    await expect(phone.getByTestId("arena-option-0")).toBeDisabled();
    expect([...publicFrames, ...playerFrames].join(" ")).not.toMatch(
      /"correctIndex"|"distribution"|"roster"|"viewerCode"|"progress"/,
    );
    await host.getByTestId("arena-reveal").click();
    await expect(projector.locator('[data-correct="true"]')).toHaveCount(1);
    await host.getByTestId("arena-next").click();
    await expect(host.getByTestId("arena-screen")).toHaveAttribute("data-phase", "leaderboard");
    host.once("dialog", (dialog) => dialog.accept());
    await host.getByTestId("arena-end").click();
    await expect(host.getByTestId("arena-results")).toBeVisible();
    await expect(host.getByTestId("arena-results")).toContainText("SilverFox");
    await expect(phone.getByTestId("arena-screen")).toHaveAttribute("data-phase", "results");
    await expect(projector.getByTestId("arena-screen")).toHaveAttribute("data-phase", "results");
    for (const guest of [phone, projector]) {
      await expect(guest.getByTestId("arena-results")).toHaveCount(0);
      expect(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    expect([...publicFrames, ...playerFrames].join(" ")).not.toMatch(
      /results_ready|results_chunk|snapshotId|"roster"|"viewerCode"/,
    );
    await host.getByTestId("arena-save").click();
  } finally {
    await phone.close();
    await projector.close();
  }
});
