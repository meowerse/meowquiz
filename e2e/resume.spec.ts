import { expect, startGame, test } from "./fixtures";

test("an operator reload resumes the question and the projector recovers", async ({
  page,
  context,
}) => {
  await startGame(page);
  const viewer = await context.newPage();
  await viewer.goto("/viewer.html");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  const epochOf = (): Promise<string | undefined> =>
    viewer.evaluate(
      () => JSON.parse(localStorage.getItem("meowquiz:session-snapshot") ?? "{}").epoch,
    );
  const oldEpoch = await epochOf();
  expect(oldEpoch).toBeTruthy();

  // Persisted reveal: the saved session lives in IndexedDB (session.json).
  await page.getByTestId("reveal-answer").click();
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<string>((resolve) => {
            const open = indexedDB.open("meowquiz");
            open.onsuccess = () => {
              const get = open.result.transaction("files").objectStore("files").get("session.json");
              get.onsuccess = () => {
                const entry = get.result as { text?: string } | undefined;
                resolve(entry?.text ?? "");
                open.result.close();
              };
            };
          }),
      ),
    )
    .toContain('"reveal":true');

  await page.reload();
  // New host ready (idle snapshot published): the dead host's question must be
  // gone well before the 10 s lease, and no snapshot of the old epoch remains.
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeVisible();
  await expect(viewer.getByTestId("viewer-waiting")).toBeVisible({ timeout: 2000 });
  await expect.poll(epochOf).not.toBe(oldEpoch);

  await page.getByRole("button", { name: "Продолжить" }).click();
  await expect(page.getByRole("main")).toContainText("Константинополь");
  await expect(viewer.getByTestId("viewer-question")).toContainText("Константинополь");
  await expect(viewer.getByTestId("viewer-answer")).toContainText("1453");
});
