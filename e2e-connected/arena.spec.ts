import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { signedInAs } from "./helpers";

const ARENA_ORIGIN = `http://127.0.0.1:${process.env["MQ_ARENA_PORT"] ?? "4182"}`;

function observe(page: Page) {
  const messages: string[] = [];
  page.on("websocket", (ws) =>
    ws.on("framereceived", ({ payload }) => messages.push(String(payload))),
  );
  return messages;
}

test("fresh guest browser opens player and viewer Arena links without a preview marker", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 360, height: 740 },
    locale: "en-US",
  });
  const page = await context.newPage();
  try {
    await page.route("**/api/rooms/arena/viewer", (route) =>
      route.fulfill({ status: 400, json: { error: "CODE_INVALID" } }),
    );
    await page.goto(`${ARENA_ORIGIN}/arena?code=ABCDEFGH`);
    await expect(page.getByTestId("arena-screen")).toBeVisible();
    await expect(page.getByTestId("arena-join-code")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("mq_preview"))).toBeNull();

    await page.goto(`${ARENA_ORIGIN}/arena?viewer=BCDEFGHJ`);
    await expect(page.getByTestId("arena-screen")).toBeVisible();
    await expect(page.getByTestId("arena-join-code")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("mq_preview"))).toBeNull();

    // Host entry stays preview-gated in the same non-synthetic build.
    await page.goto(`${ARENA_ORIGIN}/arena?host=1`);
    await expect.poll(() => new URL(page.url()).pathname).toBe("/");
    await expect(page.getByTestId("arena-screen")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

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
    const name = phone.getByTestId("arena-name");
    await name.fill("A");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAccessibleDescription(/Use 2/);
    const nameErrorId = await name.getAttribute("aria-describedby");
    expect(nameErrorId).toBeTruthy();
    const nameError = phone.locator(`[id="${nameErrorId}"]`);
    await expect(nameError).toBeVisible();
    await expect(nameError).not.toHaveAttribute("role", "alert");
    await name.fill("SilverFox");
    await expect(name).not.toHaveAttribute("aria-invalid", "true");
    await phone.getByTestId("arena-rename").click();
    await expect(projector.getByText("SilverFox", { exact: true })).toBeVisible();
    await host.getByTestId("arena-start").click();
    await expect(projector.getByTestId("arena-question")).toBeVisible();
    await expect(projector.getByTestId("arena-option-0")).toHaveCount(0);
    await expect(phone.getByRole("timer")).toHaveAttribute("aria-live", "off");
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

test("Assessment preset flows from setup through audience results and exports", async ({
  page,
  browser,
  context,
}) => {
  await signedInAs(context, "arena-assessment");
  const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, locale: "ru-RU" });
  const projector = await context.newPage();
  try {
    await page.goto("/");
    await page.getByTestId("arena-host").click();
    await page.getByTestId("arena-sign-in").click();
    const competition = page.getByRole("radio", { name: "Соревнование" });
    const assessment = page.getByRole("radio", { name: "Проверка знаний" });
    await expect(competition).toBeChecked();
    await expect(assessment).toHaveAccessibleDescription(/не влияет на баллы/);
    await assessment.check();
    await expect(assessment).toBeChecked();
    await page.getByText("Другие настройки").click();
    await expect(page.getByLabel("Бонус за скорость")).toBeDisabled();
    await page.getByTestId("arena-create").click();
    const code = await page.getByTestId("arena-code");
    await expect(code).toHaveText(/^[A-Za-z0-9]{8}$/);
    const invitation = await code.innerText();
    const viewerUrl = await page.getByTestId("arena-viewer").getAttribute("href");
    if (!viewerUrl) throw Error("missing viewer invitation");
    await projector.goto(viewerUrl);
    await expect(projector.getByTestId("arena-code")).toHaveText(invitation);
    await expect(page.getByTestId("arena-preset")).toContainText("Проверка знаний");
    await expect(projector.getByTestId("arena-preset")).toContainText("Проверка знаний");
    await phone.goto("/");
    await phone.getByTestId("arena-enter").click();
    await phone.getByTestId("arena-join-code").fill(invitation);
    await phone.getByTestId("arena-join").click();
    await expect(phone.getByTestId("arena-name")).toBeVisible();
    await expect(phone.getByTestId("arena-preset")).toContainText("Проверка знаний");
    await page.getByTestId("arena-start").click();
    await expect(phone.getByTestId("arena-option-0")).toBeEnabled();
    await phone.getByTestId("arena-option-0").click();
    await expect(phone.getByTestId("arena-stored")).toBeVisible();
    await page.getByTestId("arena-reveal").click();
    await expect(projector.getByTestId("arena-screen")).toHaveAttribute("data-phase", "reveal");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByTestId("arena-end").click();
    await expect(page.getByTestId("arena-results")).toBeVisible();
    await expect(page.getByTestId("arena-result-preset")).toHaveText("Проверка знаний");
    const [csvDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("arena-csv").click(),
    ]);
    const csv = readFileSync(await csvDownload.path(), "utf8");
    expect(csv).toContain("Подсчёт очков;Проверка знаний");
    const [jsonDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Скачать JSON" }).click(),
    ]);
    const exported = JSON.parse(readFileSync(await jsonDownload.path(), "utf8"));
    expect(exported.settings.preset).toBe("assessment");
    await expect(phone.getByTestId("arena-preset")).toContainText("Проверка знаний");
    await expect(projector.getByTestId("arena-preset")).toContainText("Проверка знаний");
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

test("saving the previous game's results cannot claim the next snapshot", async ({ page }) => {
  await signedInAs(page.context(), "arena-delay");
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await page.getByTestId("arena-sign-in").click();
  async function finish() {
    await page.getByTestId("arena-create").click();
    await expect(page.getByTestId("arena-code")).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await page.getByTestId("arena-end").click();
    await expect(page.getByTestId("arena-results")).toBeVisible();
  }
  await finish();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      if (String(key).startsWith("arena-results/")) {
        IDBObjectStore.prototype.put = put;
        const tx = this.transaction;
        const listen = tx.addEventListener.bind(tx);
        tx.addEventListener = (type: string, cb: EventListener) => {
          if (type !== "complete") return listen(type, cb);
          listen(type, (e) => {
            document.body.dataset.pendingSave = "true";
            window.addEventListener("release-save", () => cb(e), { once: true });
          });
        };
      }
      return request;
    };
  });
  await page.getByTestId("arena-save").click();
  await expect(page.locator("body")).toHaveAttribute("data-pending-save", "true");
  page.once("dialog", (d) => d.accept());
  await page.locator(".arena header button").click();
  await finish();
  await page.evaluate(() => window.dispatchEvent(new Event("release-save")));
  // A subsequent successful IndexedDB transaction is a barrier for the save's read-back.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open("meowquiz");
      open.addEventListener("success", () => resolve(open.result));
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").count();
      tx.addEventListener("complete", () => resolve());
    });
    db.close();
  });
  const warning = page.waitForEvent("dialog", { timeout: 5000 });
  await Promise.all([
    page.locator(".arena header button").click(),
    warning.then((d) => d.dismiss()),
  ]);
  await expect(page.getByTestId("arena-results")).toBeVisible();
  await page.getByTestId("arena-save").click();
  await expect(page.getByTestId("arena-save")).toBeDisabled();
});

test("a second tab reuses the seat, a late player waits and expired seats clear offline", async ({
  page,
  browser,
}) => {
  await signedInAs(page.context(), "arena-tabs");
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await page.getByTestId("arena-sign-in").click();
  await page.getByTestId("arena-create").click();
  const code = await page.getByTestId("arena-code").innerText();
  const url = "/arena?code=" + code;
  const guest = await browser.newContext();
  const late = await browser.newPage({ viewport: { width: 320, height: 640 } });
  try {
    const first = await guest.newPage();
    await first.goto(url);
    const other = await guest.newPage();
    await other.goto(url);
    for (const tab of [first, other]) await expect(tab.getByTestId("arena-join")).toBeEnabled();
    let joins = 0;
    guest.on("request", (r) => {
      if (r.url().endsWith("/arena/join")) joins++;
    });
    await Promise.all([first, other].map((tab) => tab.getByTestId("arena-join").click()));
    for (const tab of [first, other]) await expect(tab.getByTestId("arena-join")).toHaveCount(0);
    const second = await guest.newPage();
    await second.goto(url);
    await expect(second.getByTestId("arena-name")).toBeVisible();
    expect(joins).toBe(1);
    await page.getByTestId("arena-start").click();
    await expect(second.getByTestId("arena-option-0")).toBeEnabled();
    await late.goto(url);
    await late.getByTestId("arena-join").click();
    await expect(late.getByTestId("arena-wait-next")).toBeVisible();
    await expect(late.getByTestId("arena-option-0")).toHaveCount(0);
    await second.evaluate((key) => {
      const seat = JSON.parse(localStorage.getItem(key) ?? "null");
      if (!(seat.expiresAt > Date.now())) throw Error("missing expiry");
      localStorage.setItem(key, JSON.stringify({ ...seat, expiresAt: Date.now() - 1 }));
    }, "mq:arena:join:" + code);
    await second.route("**/api/rooms/**", (r) => r.abort());
    await second.goto("/arena");
    await expect(second.getByTestId("arena-join")).toBeVisible();
    expect(
      await second.evaluate((k) => localStorage.getItem(k), "mq:arena:join:" + code),
    ).toBeNull();
    page.once("dialog", (d) => d.accept());
    await page.getByTestId("arena-end").click();
    await expect(page.getByTestId("arena-results")).toBeVisible();
  } finally {
    await guest.close();
    await late.close();
  }
});

test("selecting the same Arena from the room list preserves the original host", async ({
  page,
}) => {
  await signedInAs(page.context(), "arena-owner-list");
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await page.getByTestId("arena-sign-in").click();
  await page.getByTestId("arena-create").click();
  const code = await page.getByTestId("arena-code").innerText();
  let admissions = 0;
  page.on("request", (req) => {
    if (req.url().includes("/operators/self")) admissions++;
  });
  for (let i = 0; i < 4; i++) {
    await page.locator(".arena header button").click();
    await page.getByRole("button", { name: "Найти мои комнаты" }).click();
    await page.getByRole("button", { name: /^Комната ·/ }).click();
    await expect(page.getByTestId("arena-code")).toHaveText(code);
  }
  expect(admissions).toBe(0);
  page.once("dialog", (d) => d.accept());
  await page.getByTestId("arena-end").click();
  await expect(page.getByTestId("arena-results")).toBeVisible();
});

test("owner rebind requests fresh login without revoking other devices", async ({ page }) => {
  await signedInAs(page.context(), "arena-rebind");
  await page.routeWebSocket(/\/api\/rooms\/arena\/.+\/ws/, (ws) => void ws.close({ code: 4401 }));
  await page.route("**/api/auth/login?*", (route) => route.fulfill({ status: 200, body: "Login" }));
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await page.getByTestId("arena-sign-in").click();
  await page.getByTestId("arena-create").click();
  const request = page.waitForRequest((r) => new URL(r.url()).pathname === "/api/auth/login");
  await page.locator('.arena [role="alert"] button').first().click();
  const url = new URL((await request).url());
  expect(url.searchParams.get("fresh")).toBe("1");
  expect(url.searchParams.get("return")).toBe("/arena?host=1");
});

for (const failAfterReserve of [false, true])
  test(`two tabs bound admissions when storage fails ${failAfterReserve ? "after" : "before"} reservation`, async ({
    context,
    page,
  }) => {
    let joins = 0;
    await context.route("**/api/rooms/arena/join", (route) => {
      joins++;
      return route.fulfill({
        json: { roomId: "room", token: "token", expiresAt: Date.now() + 60000 },
      });
    });
    await context.addInitScript((after) => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("mq:arena:join:") && (!after || JSON.parse(value).token))
          throw new DOMException("full", "QuotaExceededError");
        write.call(this, key, value);
      };
    }, failAfterReserve);
    const tabs = [page, await context.newPage()];
    await Promise.all(
      tabs.map(async (tab) => {
        await tab.goto("/arena?code=ABCDEFGH");
        await tab.getByTestId("arena-join").click();
      }),
    );
    for (const tab of tabs) await expect(tab.getByRole("alert")).toContainText("хранилищ");
    expect(joins).toBe(failAfterReserve ? 1 : 0);
  });
