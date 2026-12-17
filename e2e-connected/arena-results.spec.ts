import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "../e2e/fixtures";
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

// The connected harness mounts the rooms Worker only; the library BFF's session probe would 404.
async function stubSession(page: Page) {
  await page.route("**/api/auth/session", (route) => route.fulfill({ json: {} }));
}

async function openImported(page: Page) {
  await stubSession(page);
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

test("setup scoring presets use an accessible radio group with linked help", async ({ page }) => {
  await stubSession(page);
  await signedInAs(page.context(), "arena-preset-setup");
  await page.goto("/");
  await page.getByTestId("arena-host").click();
  await page.getByTestId("arena-sign-in").click();
  const group = page.getByRole("group", { name: "Scoring" });
  await expect(group).toBeVisible();
  const competition = page.getByRole("radio", { name: "Competition" });
  const assessment = page.getByRole("radio", { name: "Assessment" });
  await expect(competition).toBeChecked();
  await expect(assessment).not.toBeChecked();
  await expect(competition).toHaveAccessibleDescription(/1000–500 points/);
  await expect(assessment).toHaveAccessibleDescription(/not scored/);
  await expect(page.getByText(/speed is shown but not scored/i)).toBeVisible();
  await assessment.check();
  await expect(assessment).toBeChecked();
  await expect(competition).not.toBeChecked();
  expect(await page.getByTestId("arena-preset-assessment").getAttribute("aria-describedby")).toBe(
    await page.getByText(/speed is shown but not scored/i).getAttribute("id"),
  );
  await axeClean(page, "setup");
});

test("results dashboard sorts, copies with fallback, prints and stays accessible at phone and desktop sizes", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = {
      copies: [] as string[],
      selection: [] as { start: number; end: number; length: number }[],
      clipboard: [] as string[],
      printed: 0,
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: (command: string) => {
        if (command !== "copy") return false;
        const active = document.activeElement;
        if (!(active instanceof HTMLTextAreaElement)) return false;
        state.copies.push(active.value);
        state.selection.push({
          start: active.selectionStart,
          end: active.selectionEnd,
          length: active.value.length,
        });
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
  await expect(page.getByTestId("arena-result-preset")).toHaveText("Competition");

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
  const fallbackSelection = await page.evaluate(
    () =>
      (
        window as unknown as {
          arenaResultsTest: { selection: { start: number; end: number; length: number }[] };
        }
      ).arenaResultsTest.selection.at(-1) ?? null,
  );
  expect(fallbackSelection).toEqual({ start: 0, end: copy.length, length: copy.length });
  await expect(page.getByTestId("arena-copy")).toBeFocused();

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

  const copyCount = () =>
    page.evaluate(
      () =>
        (window as unknown as { arenaResultsTest: { copies: string[] } }).arenaResultsTest.copies
          .length,
    );
  await page.getByTestId("arena-table").selectOption("participants");
  await page.getByTestId("arena-copy").click();
  await expect.poll(copyCount).toBe(3);
  const participantsCopy = await page.evaluate(
    () =>
      (window as unknown as { arenaResultsTest: { copies: string[] } }).arenaResultsTest.copies.at(
        -1,
      ) ?? "",
  );
  const participantsText = [
    "Scoring\tCompetition",
    "Rank\tNickname\tPoints\tCorrect\tIncorrect\tUnanswered\tAccuracy\tAvg. time (s)",
    "1\t'=Alice\t1500\t1\t0\t1\t50%\t1.2",
    "2\tBob\t1000\t1\t1\t0\t50%\t2",
    "3\tCara\t500\t0\t0\t1\t0%\t—",
  ].join("\r\n");
  expect(participantsCopy).toBe(participantsText.replaceAll("\r\n", "\n"));

  await page.evaluate(() => {
    const state = (window as unknown as { arenaResultsTest: { clipboard: string[] } })
      .arenaResultsTest;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          state.clipboard.push(text);
          return Promise.resolve();
        },
      },
    });
  });
  await page.getByTestId("arena-copy").click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { arenaResultsTest: { clipboard: string[] } }).arenaResultsTest
            .clipboard.length,
      ),
    )
    .toBe(1);
  expect(
    await page.evaluate(() => {
      const state = (window as unknown as { arenaResultsTest: { clipboard: string[] } })
        .arenaResultsTest;
      return { clipboard: state.clipboard, copies: state.copies.length };
    }),
  ).toEqual({ clipboard: [participantsText], copies: 3 });
  await expect(page.getByTestId("arena-copy")).toBeFocused();

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("arena-csv").click(),
  ]);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv).toContain("'=Alice");
  expect(csv).toContain("\uFEFF");
  expect(csv).toContain("Scoring,Competition");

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
    await stubSession(page);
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
    const reconnect = async () => {
      const before = net.opened();
      net.block(true);
      net.drop();
      await expect.poll(() => net.opened()).toBeGreaterThan(before);
      net.block(false);
    };

    await reconnect();
    await expect.poll(readyFrames).toBe(2);
    await expect(page.getByTestId("arena-results")).toContainText("SilverFox");

    // A tampered reissued chunk must reach the client's digest check, proving reconnect
    // re-consumes the snapshot rather than leaving the old rendered state untouched.
    net.rewrite((frame) => {
      if (!frame.includes('"t":"results_chunk"')) return frame;
      const parsed = JSON.parse(frame) as { data: string };
      return JSON.stringify({ ...parsed, data: "!" + parsed.data.slice(1) });
    });
    await reconnect();
    await expect.poll(readyFrames).toBe(3);
    await expect(page.getByRole("alert")).toContainText(/verify the results/i);
    net.rewrite(null);
    await reconnect();
    await expect.poll(readyFrames).toBe(4);
    await expect(page.getByRole("alert")).toBeHidden();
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
