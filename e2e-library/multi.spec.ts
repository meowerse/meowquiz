import { expect, test } from "@playwright/test";
import { contentHash } from "../src/core/content-hash";
import { newProfile, ORIGIN, signIn, watchErrors } from "./helpers";

test("a published multiple-correct quiz opens and plays from the public library without notes", async ({
  browser,
}) => {
  const owner = await newProfile(browser);
  const guest = await newProfile(browser);
  const problems: string[] = [];
  watchErrors(owner.page, problems);
  watchErrors(guest.page, problems);
  try {
    const page = owner.page;
    await signIn(page, `public-multi-${crypto.randomUUID()}`);
    const doc = {
      schema: 3,
      title: "Публичное мульти",
      version: "1",
      themes: [
        {
          name: "Тема",
          questions: [
            {
              type: "multi",
              text: "Выберите A и C",
              options: ["Option A", "Option B", "Option C"],
              correct: [0, 2],
              notes: "PRIVATE_MARKER",
            },
          ],
        },
      ],
    };
    const uid = "q_" + crypto.randomUUID().replaceAll("-", "");
    const api = "/api/library/v1";
    const changes = await page.request.get(api + "/changes?since=0&gen=");
    const { gen } = await changes.json();
    const stored = await page.request.put(api + "/quizzes/" + uid + "?gen=" + gen, {
      headers: { origin: ORIGIN, "x-mq-csrf": "1" },
      data: { baseRev: 0, hash: await contentHash(doc), doc },
    });
    expect(stored.ok()).toBe(true);
    const head = (await stored.json()) as { head: { rev: number; hash: string } };
    const published = await page.request.post("/api/library/public/v1/mine", {
      headers: { origin: ORIGIN, "x-mq-csrf": "1" },
      data: {
        uid,
        rev: head.head.rev,
        hash: head.head.hash,
        category: "general",
        language: "ru",
        visibility: "unlisted",
        ack: true,
      },
    });
    expect(published.ok()).toBe(true);
    const item = (await published.json()) as { item: { pid: string } };
    const link = `/discover?p=${item.item.pid}`;

    const discover = guest.page;
    await discover.goto(link);
    await expect(discover.getByText("Тема").first()).toBeVisible();
    expect(await discover.locator("body").textContent()).not.toContain("PRIVATE_MARKER");
    expect(await discover.locator("body").textContent()).not.toContain("Option A");
    await discover.getByRole("button", { name: "Играть на устройстве" }).click();
    await expect(discover.getByTestId("team-name-0")).toBeVisible();
    await discover.getByTestId("team-name-0").fill("Альфа");
    await discover.getByTestId("team-name-1").fill("Бета");
    await discover.getByTestId("start-quiz").click();
    await discover.getByTestId("tile-0-0").click();
    await expect(discover.locator(".option-card")).toHaveCount(3);
    await discover.getByTestId("option-0").click();
    await discover.getByTestId("option-2").click();
    await discover.getByTestId("reveal-answer").click();
    await expect(discover.locator(".option-card.is-correct")).toHaveCount(2);
    await expect(discover.getByTestId("answer-panel")).not.toContainText("A. Option A");
    await expect(discover.getByTestId("answer-panel")).not.toContainText("C. Option C");
    await expect(discover.locator(".answer-text")).toHaveCount(0);
    await expect(discover.getByTestId("multi-picked-verdict")).toHaveText("Набор совпал");
    await expect(discover.locator("body")).not.toContainText("PRIVATE_MARKER");
    expect(problems).toEqual([]);
  } finally {
    await owner.context.close();
    await guest.context.close();
  }
});
