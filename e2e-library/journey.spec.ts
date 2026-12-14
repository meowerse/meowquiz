import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { unzipSync } from "fflate";
import {
  as,
  closePanel,
  cloudView,
  createQuiz,
  deviceView,
  editQuiz,
  IMAGE,
  newProfile,
  noTokensInStorage,
  openPanel,
  serverLog,
  serverState,
  signIn,
  syncNow,
  titles,
  watchErrors,
} from "./helpers";

// F1 acceptance journey (spec 4.1): two browser profiles A and B against the real library Worker app,
// real BFF and a fake Auth issuer, on one origin. Step 8 is restore-as-new-revision (see the PR).
test("library journey: sign in, import, sync, offline, conflict, history, export, sign-out", async ({
  browser,
}) => {
  const problems: string[] = [];
  const A = await newProfile(browser);
  const B = await newProfile(browser);
  watchErrors(A.page, problems);
  watchErrors(B.page, problems);

  await test.step("1 sign in: HttpOnly cookie, session endpoint, no token in page storage", async () => {
    await signIn(A.page, "alice");
    const cookies = await A.context.cookies();
    const sid = cookies.find((c) => c.name === "__Host-mq_sid");
    expect(sid?.httpOnly).toBe(true);
    expect(sid?.secure).toBe(true);
    expect(await A.page.evaluate(() => document.cookie)).not.toContain("mq_sid");
    const session = (await (await A.page.request.get("/api/auth/session")).json()) as {
      sub: string;
    };
    expect(session.sub).toBe("alice");
    await noTokensInStorage(A.page);
  });

  await test.step("2 import one quiz with remove-the-original ticked: it moves to the cloud, the other stays on this device", async () => {
    await createQuiz(A.page, "Локальный один", "вопрос один", true);
    await createQuiz(A.page, "Локальный два", "вопрос два");
    await openPanel(A.page);
    await A.page.getByTestId("library-panel").getByLabel("Локальный один").check();
    await A.page.getByTestId("library-import-remove").check(); // the default is COPY (design 5.1)
    await A.page.getByTestId("library-import").click();
    await expect(A.page.getByText("Добавлено в облако", { exact: false })).toBeVisible();
    await closePanel(A.page);
    await expect.poll(async () => (await serverState(A.page))["quizzes"]).toEqual({ n: 1 });
    expect((await serverState(A.page))["media"]).toEqual({ n: 1 });
    // The device list refreshes asynchronously after the move: poll instead of a one-shot read.
    await expect.poll(() => titles(A.page)).toEqual(expect.arrayContaining(["Локальный два"]));
    expect(await titles(A.page)).not.toContain("Локальный один");
  });

  await test.step("3 second device: the quiz appears with its image", async () => {
    await signIn(B.page, "alice");
    await cloudView(B.page);
    await expect.poll(() => titles(B.page)).toContain("Локальный один");
    await B.page.getByTestId("open-editor").click();
    await expect(B.page.getByTestId("editor-question-1")).toHaveValue(/вопрос один.*\[\[img:/s);
    await expect(B.page.locator(".editor-question").nth(1).locator("img").first()).toBeVisible();
  });

  await test.step("4 edit + image on B: A pulls the revision; the same image uploads once (dedupe)", async () => {
    await serverLog(B.page, true);
    const q1 = B.page.getByTestId("editor-question-1");
    await q1.fill(`${await q1.inputValue()} правка B`);
    await B.page
      .locator(".editor-question")
      .nth(1)
      .getByRole("button", { name: "Добавить изображение" })
      .click();
    await B.page.getByTestId("question-image-input").setInputFiles(IMAGE);
    await expect(B.page.getByText("Изображение добавлено", { exact: true })).toBeVisible();
    await B.page.getByTestId("editor-save").click();
    await expect(B.page.getByText("Набор сохранён")).toBeVisible();
    await B.page.getByRole("button", { name: "Меню" }).click();
    await syncNow(B.page);
    const log = await serverLog(B.page);
    expect(log.filter((l) => l.startsWith("PUT /api/library/v1/quizzes/")).length).toBe(1);
    expect(log.some((l) => l.startsWith("POST /api/library/v1/media/missing"))).toBe(true);
    expect(log.some((l) => l.startsWith("PUT /api/library/v1/media/"))).toBe(false); // dedupe
    expect((await serverState(B.page))["media"]).toEqual({ n: 1 });
    await cloudView(A.page);
    await syncNow(A.page);
    await A.page.getByTestId("open-editor").click();
    await expect(A.page.getByTestId("editor-question-1")).toHaveValue(/правка B/);
    await A.page.getByRole("button", { name: "Меню" }).click();
  });

  await test.step("5 offline edit on A: pending status, reload offline, still editable and playable", async () => {
    await A.context.setOffline(true);
    await editQuiz(A.page, "Локальный один", "офлайн правка A");
    await expect(A.page.getByTestId("library-status")).toHaveText(/Не синхронизировано|Нет связи/, {
      timeout: 30_000,
    });
    await A.page.reload();
    await expect(A.page.getByTestId("quiz-select")).toHaveAttribute("data-source", "cloud");
    await expect.poll(() => titles(A.page)).toContain("Локальный один");
    // Playing needs a complete quiz; the journey's quizzes are drafts, so "plays it" is not covered here.
    await A.page.getByTestId("open-editor").click();
    await expect(A.page.getByTestId("editor-question-1")).toHaveValue("офлайн правка A");
    await A.page.getByRole("button", { name: "Меню" }).click();
  });

  await test.step("6 reconnect: exactly one PUT for the dirty quiz, no media moves", async () => {
    await serverLog(A.page, true);
    await A.context.setOffline(false);
    await A.page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    await expect(A.page.getByTestId("library-status")).toHaveText("Всё синхронизировано", {
      timeout: 30_000,
    });
    const log = await serverLog(A.page);
    expect(log.filter((l) => l.startsWith("PUT /api/library/v1/quizzes/")).length).toBe(1);
    expect(log.some((l) => /\/media\/[0-9a-f]+\./.test(l) && l.startsWith("PUT"))).toBe(false);
    expect(log.some((l) => l.includes("/changes"))).toBe(true);
  });

  await test.step("7 concurrent offline edits: one wins, the other becomes a conflict copy; both converge", async () => {
    await A.context.setOffline(true);
    await B.context.setOffline(true);
    await editQuiz(A.page, "Локальный один", "правка A конфликт");
    await editQuiz(B.page, "Локальный один", "правка B конфликт");
    await A.context.setOffline(false);
    await A.page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    await expect(A.page.getByTestId("library-status")).toHaveText("Всё синхронизировано", {
      timeout: 30_000,
    });
    await B.context.setOffline(false);
    await B.page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    await expect.poll(() => titles(B.page), { timeout: 30_000 }).toHaveLength(2);
    await syncNow(A.page);
    for (const page of [A.page, B.page]) {
      await expect.poll(() => titles(page)).toHaveLength(2);
      expect((await titles(page)).filter((t) => /conflict/.test(t)).length).toBe(1);
    }
    // both texts survive byte-for-byte, on both devices
    for (const page of [A.page, B.page]) {
      await page.getByTestId("open-editor").click();
      const items = page.getByTestId("editor-list").locator("button");
      await expect(items).toHaveCount(2);
      const seen: string[] = [];
      for (const index of [0, 1]) {
        const title = (await items.nth(index).locator(".quiz-list-title").textContent()) ?? "";
        await items.nth(index).click();
        await expect(page.getByTestId("editor-title")).toHaveValue(title);
        seen.push(await page.getByTestId("editor-question-1").inputValue());
      }
      expect(seen.join("|")).toContain("правка A конфликт");
      expect(seen.join("|")).toContain("правка B конфликт");
      await page.getByRole("button", { name: "Меню" }).click();
    }
  });

  await test.step("8 history: restore an old revision as a NEW revision (connected-game start follows the rooms integration)", async () => {
    const before = (await serverState(A.page))["revisions"] as { n: number };
    await openPanel(A.page);
    await A.page
      .getByTestId("library-panel")
      .getByRole("button", { name: /^Локальный один$/ })
      .click();
    const revisions = A.page.getByTestId("library-revisions").getByRole("listitem");
    await expect(revisions.last()).toBeVisible();
    await revisions.last().getByRole("button", { name: "Вернуть эту версию" }).click();
    await expect(A.page.getByText("Версия восстановлена", { exact: false })).toBeVisible();
    await closePanel(A.page);
    const after = (await serverState(A.page))["revisions"] as { n: number };
    expect(after.n).toBe(before.n + 1);
  });

  await test.step("9 export: a normal .mquiz with title ids and no uid or sidecar data", async () => {
    await openPanel(A.page);
    const [download] = await Promise.all([
      A.page.waitForEvent("download"),
      A.page.getByTestId("library-export").click(),
    ]);
    const names = Object.keys(
      unzipSync(new Uint8Array(await readFile((await download.path()) ?? ""))),
    );
    expect(names.length).toBeGreaterThan(0);
    expect(names.some((n) => /q_[0-9a-f]{32}/.test(n) || n.includes("sync.json"))).toBe(false);
    expect(names.some((n) => n.startsWith("quizzes/"))).toBe(true);
    await closePanel(A.page);
  });

  await test.step("10 sign-out isolation: warn, keep locked; another account sees nothing; the same account gets it back", async () => {
    const quizzesOnServer = (await serverState(A.page))["quizzes"];
    // an unsynced edit, offline, then sign out: the warning appears
    await A.context.setOffline(true);
    await editQuiz(A.page, "Локальный один", "несинхронизированная правка");
    await openPanel(A.page);
    await A.page.getByTestId("library-signout").click();
    await expect(A.page.getByTestId("signout-unsynced")).toBeVisible();
    await A.page.getByTestId("signout-keeplocked").click();
    // every cloud quiz is hidden; This device quizzes remain
    await expect(A.page.getByTestId("library-signin")).toBeVisible();
    expect(await titles(A.page)).toContain("Локальный два");
    expect((await titles(A.page)).join("|")).not.toContain("Локальный один");
    // C signs in on A's profile: none of A's data, nothing uploaded
    await A.context.setOffline(false);
    await A.page.reload();
    await as(A.page, "carol");
    await expect(A.page.getByTestId("library-signin")).toBeVisible();
    await serverLog(A.page, true);
    await A.page.getByTestId("library-signin").click();
    await expect(A.page.getByTestId("quiz-location")).toBeVisible();
    await cloudView(A.page);
    expect((await titles(A.page)).join("|")).not.toContain("Локальный");
    await expect(A.page.getByTestId("quiz-select")).not.toContainText("Локальный один");
    await deviceView(A.page);
    expect((await titles(A.page)).join("|")).not.toContain("Локальный один");
    expect((await serverLog(A.page)).filter((l) => l.startsWith("PUT")).length).toBe(0);
    expect((await serverState(A.page))["quizzes"]).toEqual(quizzesOnServer);
    // C signs out (nothing unsynced), A signs in again: the locked quiz is back and syncs
    await openPanel(A.page);
    await A.page.getByTestId("library-signout").click();
    await A.page.getByTestId("signout-confirm").click();
    // onDone runs after the logout request: navigating earlier aborts it and carol stays signed in
    await expect(A.page.getByTestId("library-signin")).toBeVisible();
    await signIn(A.page, "alice");
    await cloudView(A.page);
    await expect.poll(() => titles(A.page)).toContain("Локальный один");
    await expect(A.page.getByTestId("library-status")).toHaveText("Всё синхронизировано", {
      timeout: 30_000,
    });
    await B.page.reload();
    await cloudView(B.page);
    await B.page.getByTestId("open-editor").click();
    await B.page.getByTestId("editor-list").locator("button").first().click();
    const texts: string[] = [];
    for (const index of [0, 1]) {
      const item = B.page.getByTestId("editor-list").locator("button").nth(index);
      const title = (await item.locator(".quiz-list-title").textContent()) ?? "";
      await item.click();
      await expect(B.page.getByTestId("editor-title")).toHaveValue(title);
      texts.push(await B.page.getByTestId("editor-question-1").inputValue());
    }
    expect(texts.join("|")).toContain("несинхронизированная правка");
    await B.page.getByRole("button", { name: "Меню" }).click();
  });

  await test.step("10b keep an independent local copy: it stays after sign-out and has no link", async () => {
    await A.context.setOffline(true);
    await editQuiz(A.page, "Локальный один", "копия на устройстве");
    await openPanel(A.page);
    await A.page.getByTestId("library-signout").click();
    await expect(A.page.getByTestId("signout-unsynced")).toBeVisible();
    await A.page.getByTestId("signout-keepcopy").click();
    await expect(A.page.getByTestId("library-signin")).toBeVisible();
    await expect.poll(() => titles(A.page)).toContain("Локальный один");
    // the cloud space is gone (nothing left locked) and the copy is an ordinary device quiz
    await expect(A.page.getByTestId("library-open")).toHaveCount(0);
    await A.page.getByTestId("open-editor").click();
    await A.page
      .getByTestId("editor-list")
      .locator("button")
      .filter({ hasText: "Локальный один" })
      .click();
    await expect(A.page.getByTestId("editor-question-1")).toHaveValue("копия на устройстве");
  });

  expect(problems).toEqual([]);
});
