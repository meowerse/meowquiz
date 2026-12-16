import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { arenaDefaults } from "../src/core/arena";
import { buildSnapshot } from "../src/core/results";
import { signedInAs, watchSockets } from "./helpers";

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const SIZES = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 1280, height: 720 },
];

test.use({ locale: "en-US", extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" } });

const fixture = buildSnapshot({
  snapshotId: "c".repeat(32),
  createdAt: 20_000,
  startedAt: 10_000,
  endedAt: 20_000,
  endReason: "host",
  settings: { ...arenaDefaults("competition"), language: "en" },
  quiz: {
    title: "=Results QA",
    quiz_rev: "qa",
    questions: [
      {
        qKey: "q000",
        type: "choice",
        text: "First question",
        options: ["=Yes", "No"],
        correctIndex: 0,
        base: 1000,
      },
      {
        qKey: "q001",
        type: "choice",
        text: "Second question",
        options: ["One", "Two", "Three"],
        correctIndex: 2,
        base: 1000,
      },
    ],
  },
  participants: [
    {
      pid: "p1",
      nick: "=Alice",
      genNick: "=Alice",
      firstQ: 0,
      kicked: false,
      leftQ: null,
      points: 1500,
    },
    { pid: "p2", nick: "Bob", genNick: "Bob", firstQ: 0, kicked: false, leftQ: null, points: 1000 },
    {
      pid: "p3",
      nick: "Cara",
      genNick: "Cara",
      firstQ: 1,
      kicked: false,
      leftQ: null,
      points: 500,
    },
  ],
  answers: {
    q000: { p1: [0, 1200, 1500, true], p2: [1, 2500, 0, false] },
    q001: { p2: [2, 1500, 1000, true] },
  },
  skipped: [],
  adjustments: [],
});

async function openImported(page: Page) {
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await expect(page).toHaveURL(/\/arena\?host=1$/);
  await page.locator('input[type="file"][accept=".json"]').setInputFiles({
    name: "results.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(fixture)),
  });
  await expect(page.getByTestId("arena-results")).toBeVisible();
}

async function axeClean(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(
    results.violations.map((v) => `${label}: ${v.id} ${v.nodes.map((n) => n.target).join(" ")}`),
  ).toEqual([]);
}

async function expectTouchTargets(page: Page) {
  const small = await page
    .getByTestId("arena-results")
    .locator("button, select, a")
    .evaluateAll((elements) =>
      elements.flatMap((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          rect.width === 0 ||
          rect.height === 0
        )
          return [];
        return rect.width < 44 || rect.height < 44
          ? [`${element.tagName} ${element.textContent?.trim()} ${rect.width}x${rect.height}`]
          : [];
      }),
    );
  expect(small).toEqual([]);
}

test("results dashboard sorts, copies with fallback, prints and stays accessible at phone and desktop sizes", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = { copies: [] as string[], printed: 0 };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: (command: string) => {
        if (command !== "copy") return false;
        const active = document.activeElement;
        state.copies.push(active instanceof HTMLTextAreaElement ? active.value : "");
        return true;
      },
    });
    window.print = () => {
      state.printed += 1;
    };
    (window as unknown as Record<string, unknown>)["arenaResultsTest"] = state;
  });
  await openImported(page);
  const summary = page.getByTestId("arena-summary");
  await expect(page.getByTestId("arena-results")).toContainText("=Results QA");

  await expect(
    summary.locator(".ar-stats > div").filter({ hasText: "Unanswered" }).locator("strong"),
  ).toHaveText("2");

  await page.getByTestId("arena-tab-participants").click();
  const participants = page.getByTestId("arena-participants");
  await expect(participants.locator("tbody tr").first()).toContainText("=Alice");
  await page.getByTestId("arena-sort-points").click();
  await expect(participants.locator("tbody tr").first()).toContainText("Cara");
  await expect(participants.locator("th").nth(2)).toHaveAttribute("aria-sort", "ascending");
  await page.getByTestId("arena-sort-points").click();
  await expect(participants.locator("tbody tr").first()).toContainText("=Alice");
  await expect(participants.locator("th").nth(2)).toHaveAttribute("aria-sort", "descending");

  await page.getByTestId("arena-tab-questions").click();
  const questions = page.getByTestId("arena-questions");
  await expect(questions).toContainText("Second question");
  const before = await questions.locator(".ar-item h3").allTextContents();
  await page.getByTestId("arena-question-sort").click();
  await expect(page.getByTestId("arena-question-sort")).toHaveAttribute("aria-pressed", "true");
  const after = await questions.locator(".ar-item h3").allTextContents();
  expect(after[0]).toContain("Second question");
  expect(after).not.toEqual(before);
  await page.getByTestId("arena-question-sort").click();

  await page.getByTestId("arena-tab-participants").click();
  await page.getByTestId("arena-table").selectOption("answers");
  await page.getByTestId("arena-copy").click();
  const copiedStatus = page.getByTestId("arena-results").getByRole("status");
  await expect(copiedStatus).toHaveText("Copied");
  const copy = await page.evaluate(
    () =>
      (window as unknown as { arenaResultsTest: { copies: string[] } }).arenaResultsTest.copies.at(
        -1,
      ) ?? "",
  );
  expect(copy).toContain("Nickname\t#\tQuestion\tAnswer");
  expect(copy).toContain("'=Alice\t1\tFirst question\tA. =Yes");
  expect(copy).not.toMatch(/(^|\t)=Alice\t/);

  await page.getByTestId("arena-table").selectOption("questions");
  await page.getByTestId("arena-copy").click();
  const questionCopy = await page.evaluate(
    () =>
      (window as unknown as { arenaResultsTest: { copies: string[] } }).arenaResultsTest.copies.at(
        -1,
      ) ?? "",
  );
  expect(questionCopy).toContain("#\tQuestion\tAccuracy\tUnanswered");
  expect(questionCopy).toContain("Second question");

  await page.getByTestId("arena-table").selectOption("participants");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("arena-csv").click(),
  ]);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv).toContain("'=Alice");
  expect(csv).toContain("\uFEFF");

  await page.getByTestId("arena-print").click();
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { arenaResultsTest: { printed: number } }).arenaResultsTest.printed,
    ),
  ).toBe(1);
  await page.emulateMedia({ media: "print" });
  for (const id of ["arena-summary", "arena-participants", "arena-questions"])
    await expect(page.getByTestId(id)).toBeVisible();
  await expect(page.locator(".ar-tools")).toBeHidden();
  await expect(page.getByTestId("arena-results").locator("nav")).toBeHidden();
  await page.emulateMedia({ media: "screen" });

  for (const size of SIZES) {
    await page.setViewportSize(size);
    for (const tab of ["summary", "participants", "questions"] as const) {
      await page.getByTestId(`arena-tab-${tab}`).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await expectTouchTargets(page);
      await axeClean(page, `${tab} ${size.width}x${size.height}`);
    }
  }
});

test("results recover after socket reconnect, reload and local history reopen", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const net = await watchSockets(page);
  await signedInAs(page.context(), "arena-results-recovery");
  const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, locale: "en-US" });
  try {
    await page.goto("/");
    await page.getByTestId("arena-host").click();
    await page.getByTestId("arena-sign-in").click();
    await page.getByTestId("arena-create").click();
    const code = await page.getByTestId("arena-code").innerText();
    await phone.goto("/");
    await phone.getByTestId("arena-enter").click();
    await phone.getByTestId("arena-join-code").fill(code);
    await phone.getByTestId("arena-join").click();
    await expect(phone.getByTestId("arena-name")).toBeVisible();
    await phone.getByTestId("arena-name").fill("SilverFox");
    await phone.getByTestId("arena-rename").click();
    await expect(phone.getByText("SilverFox", { exact: true })).toBeVisible();
    await page.getByTestId("arena-start").click();
    await expect(phone.getByTestId("arena-option-0")).toBeEnabled();
    await phone.getByTestId("arena-option-0").click();
    await expect(phone.getByTestId("arena-stored")).toBeVisible();
    await page.getByTestId("arena-reveal").click();
    await page.getByTestId("arena-next").click();
    await expect(page.getByTestId("arena-screen")).toHaveAttribute("data-phase", "leaderboard");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByTestId("arena-end").click();
    await expect(page.getByTestId("arena-results")).toContainText("SilverFox");
    const readyFrames = () =>
      net.frames.filter((frame) => frame.includes('"t":"results_ready"')).length;
    await expect.poll(readyFrames).toBe(1);

    const opened = net.opened();
    net.block(true);
    net.drop();
    await expect.poll(() => net.opened()).toBeGreaterThan(opened);
    net.block(false);
    await expect.poll(readyFrames).toBe(2);
    await expect(page.getByTestId("arena-results")).toContainText("SilverFox");

    page.once("dialog", (dialog) => dialog.accept());
    await page.reload();
    await expect(page.getByTestId("arena-sign-in")).toBeVisible();
    await page.getByTestId("arena-sign-in").click();
    await expect(page.getByTestId("arena-resume")).toBeVisible();
    await page.getByTestId("arena-resume").click();
    await expect(page.getByTestId("arena-results")).toContainText("SilverFox");
    await page.getByTestId("arena-save").click();
    await expect(page.getByTestId("arena-save")).toBeDisabled();

    await page.reload();
    const history = page
      .locator("aside .ar-card")
      .filter({ hasText: "Results on this device" })
      .getByRole("button", { name: /Demo quiz/ });
    await expect(history).toBeVisible();
    await history.click();
    await expect(page.getByTestId("arena-results")).toContainText("SilverFox");
  } finally {
    await phone.close();
  }
});
