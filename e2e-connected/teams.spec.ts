import type { Browser, Locator } from "@playwright/test";
import { expect, test } from "../e2e/fixtures";
import {
  closeRoomPanel,
  createRoom,
  joinDisplay,
  mintViewerCode,
  openRoomPanel,
  signedInAs,
} from "./helpers";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 720 };

async function teamsSession(browser: Browser) {
  const phoneCtx = await browser.newContext({ viewport: PHONE, locale: "ru-RU" });
  await signedInAs(phoneCtx, `teams-${crypto.randomUUID()}`);
  const phone = await phoneCtx.newPage();
  const tvCtx = await browser.newContext({ viewport: DESKTOP, locale: "ru-RU" });
  const tv = await tvCtx.newPage();
  await createRoom(phone);
  await joinDisplay(tv, await mintViewerCode(phone));
  return { phoneCtx, phone, tvCtx, tv };
}

const rowNames = (dialog: Locator) =>
  dialog
    .getByTestId("team-row")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-team-name")));

test("the phone operator manages teams and the TV projector follows; state survives reload", async ({
  browser,
}) => {
  const { phoneCtx, phone, tvCtx, tv } = await teamsSession(browser);
  await openRoomPanel(phone);
  await expect(phone.getByTestId("remote-teams")).toBeEnabled();
  await phone.getByTestId("remote-teams").click();
  const dialog = phone.getByTestId("team-dialog");
  await expect(dialog.getByTestId("team-row")).toHaveCount(2);

  await dialog.getByTestId("team-add").click();
  await expect(dialog.getByTestId("team-row")).toHaveCount(3);
  const added = dialog.locator('[data-testid="team-row"][data-team-name="Команда 3"]');
  await added.getByRole("button", { name: "Переименовать: Команда 3" }).click();
  await added.getByTestId("team-rename-input").fill("Гости");
  await added.getByTestId("team-rename-save").click();
  const guests = dialog.locator('[data-testid="team-row"][data-team-name="Гости"]');
  await expect(guests).toBeVisible();

  await guests.getByRole("combobox", { name: "Цвет: Гости" }).selectOption("4");
  await expect(guests.locator(".team-dot")).toHaveAttribute("data-n", "5");
  await guests.getByRole("button", { name: "Выше: Гости" }).click();
  await expect.poll(() => rowNames(dialog)).toEqual(["Команда 1", "Гости", "Команда 2"]);

  await guests.getByRole("button", { name: "Плюс 100: Гости" }).click();
  await expect(guests.locator(".team-manage-score")).toContainText("100");
  await expect(tv.locator(".scoreboard-item").filter({ hasText: "Гости" })).toContainText("100");

  // Add an unused team, then remove it remotely; the active roster returns to three.
  await dialog.getByTestId("team-add").click();
  await expect(dialog.getByTestId("team-row")).toHaveCount(4);
  await dialog
    .locator('[data-testid="team-row"][data-team-name="Команда 4"]')
    .getByRole("button", { name: "Удалить: Команда 4" })
    .click();
  await expect(dialog.getByTestId("team-row")).toHaveCount(3);

  // Archived teams disappear from the projector but stay restorable with their history.
  await guests.getByRole("button", { name: "В архив: Гости" }).click();
  await expect(dialog.getByTestId("team-archived-row")).toContainText("Гости");
  await expect(tv.locator(".scoreboard-item").filter({ hasText: "Гости" })).toHaveCount(0);
  await dialog.getByTestId("team-dialog-done").click();
  await expect(dialog).toBeHidden();
  await closeRoomPanel(phone);

  await phone.reload();
  await expect(phone.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await openRoomPanel(phone);
  await phone.getByTestId("remote-teams").click();
  const reloaded = phone.getByTestId("team-dialog");
  await expect(reloaded.getByTestId("team-archived-row")).toContainText("Гости");
  await expect(
    reloaded.getByTestId("team-archived-row").locator(".team-manage-score"),
  ).toContainText("100");
  await reloaded.getByRole("button", { name: "Вернуть из архива: Гости" }).click();
  await expect(reloaded.getByTestId("team-archived-row")).toHaveCount(0);
  await expect(tv.locator(".scoreboard-item").filter({ hasText: "Гости" })).toContainText("100");
  await reloaded.getByTestId("team-dialog-done").click();
  await expect(reloaded).toBeHidden();
  await closeRoomPanel(phone);

  await phoneCtx.close();
  await tvCtx.close();
});
