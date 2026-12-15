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
    let created = 0;
    host.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/rooms/arena") created++;
    });
    await host.getByTestId("arena-sign-in").click();
    await expect(host.getByTestId("arena-create")).toBeEnabled();
    expect(created).toBe(0);
    await host.getByTestId("arena-create").click();
    const code = host.getByTestId("arena-code");
    await expect(code).toHaveText(/^[A-Za-z0-9]{8}$/);
    expect(created).toBe(1);
    const invitation = await code.innerText();
    const viewerUrl = await host.getByTestId("arena-viewer").getAttribute("href");
    if (!viewerUrl) throw Error("missing viewer invitation");
    await projector.goto(viewerUrl);
    await expect(projector.getByTestId("arena-code")).toHaveText(invitation);
    // Simulate loss before the server sees the first submission. The replacement socket
    // must wait for a matching open question and replay the original answer unchanged.
    await phone.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.startsWith("{") && JSON.parse(data).t === "answer") {
          const first = sessionStorage.getItem("first-attempt");
          if (!first) {
            sessionStorage.setItem("first-attempt", data);
            this.close(4000);
            return;
          }
          sessionStorage.setItem("replayed", String(first === data));
        }
        send.call(this, data);
      };
    });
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
    expect(await phone.evaluate(() => sessionStorage.getItem("replayed"))).toBe("true");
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
    const warning = host.waitForEvent("dialog");
    const back = host.goBack();
    await (await warning).dismiss();
    await back;
    await expect(host.getByTestId("arena-results")).toBeVisible();
    await host.getByTestId("arena-save").click();
    await expect(host.getByTestId("arena-save")).toBeDisabled();
  } finally {
    await phone.close();
    await projector.close();
  }
});

test("one classroom can join from one address and submit a simultaneous burst", async ({
  page,
}) => {
  await signedInAs(page.context(), "arena-classroom");
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await page.getByTestId("arena-sign-in").click();
  await page.getByTestId("arena-create").click();
  const invitation = await page.getByTestId("arena-code").innerText();
  const players = await page.evaluateHandle(async (code) => {
    const api = "/api/rooms/arena";
    const join = () =>
      fetch(api + "/join", {
        method: "POST",
        headers: { "content-type": "application/json", "x-mq-csrf": "1" },
        body: JSON.stringify({ code }),
      });
    const seats = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const res = await join();
        if (!res.ok) throw Error("join " + res.status);
        const { roomId, token } = await res.json();
        const ws = new WebSocket(
          location.origin.replace(/^http/, "ws") + api + "/" + roomId + "/ws",
          ["meowquiz.room.v2", "tok." + token],
        );
        const player = { ws, ready: false, stored: false, sent: false };
        ws.addEventListener("message", ({ data }) => {
          if (data === "hb") return;
          const f = JSON.parse(data);
          if (f.t === "ping") ws.send(JSON.stringify({ t: "pong", nonce: f.nonce }));
          if (f.t === "state") {
            player.ready = true;
            if (f.view.phase === "open" && !player.sent) {
              player.sent = true;
              ws.send(JSON.stringify({ t: "answer", id: "burst", q: f.view.question.q, r: 0 }));
            }
          }
          if (f.stored) player.stored = true;
        });
        return player;
      }),
    );
    const extra = await join();
    if (extra.status !== 409 || (await extra.json()).error !== "full")
      throw Error("51st join was not rejected as full");
    return seats;
  }, invitation);
  await expect
    .poll(() => players.evaluate((seats) => seats.filter((p) => p.ready).length))
    .toBe(50);
  await page.getByTestId("arena-start").click();
  await expect
    .poll(() => players.evaluate((seats) => seats.filter((p) => p.stored).length))
    .toBe(50);
  await expect(page.getByText("Ответили 50 из 50")).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByTestId("arena-end").click();
  await expect(page.getByTestId("arena-results")).toBeVisible();
});
