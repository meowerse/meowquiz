import type { Page } from "@playwright/test";
import { expect, test } from "../e2e/fixtures";
import { MANUAL_SETTINGS } from "../e2e/manual-settings";
import { arenaDefaults } from "../src/core/arena";
import { buildSnapshot } from "../src/core/results";
import { signedInAs } from "./helpers";

const QUIZ_ID = "q00000000000000000000000000000001";
const LONG_TITLE = "Большой набор для проверки очень длинных названий и переносов";
const QUIZ = {
  schema: 3,
  title: LONG_TITLE,
  version: "1.0.0",
  themes: [
    {
      name: "Биология и медицинские термины с длинным названием",
      questions: [
        {
          type: "choice",
          text: "Какие организмы вызывают малярию и переносятся комарами?",
          options: [
            "Бактерии",
            "Вирусы",
            "Паразиты",
            "Грибки",
            "Микоплазмы",
            "Электроэнцефалографический",
          ],
          correct: 2,
          notes: "Заметка ведущего: уточните, что речь о простейших рода Plasmodium.",
        },
        {
          type: "multi",
          text: "Выберите все верные утверждения о клеточной мембране",
          options: [
            "Состоит из липидов и белков",
            "Жёсткая целлюлозная стенка",
            "Регулирует поступление веществ",
            "Не пропускает воду",
            "Содержит углеводы",
          ],
          correct: [0, 2],
          notes: "Два верных варианта.",
        },
      ],
    },
  ],
};

const LOCALES = [
  { locale: "ru-RU", language: "ru" as const },
  { locale: "en-US", language: "en" as const },
];

async function stubSession(page: Page): Promise<void> {
  await page.route("**/api/auth/session", (route) => route.fulfill({ json: {} }));
}

async function seedHostQuiz(page: Page, language: "ru" | "en"): Promise<void> {
  await stubSession(page);
  await page.goto("/");
  await page.getByTestId("quiz-select").waitFor();
  await page.evaluate(
    async ({ quiz, settings, id }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("meowquiz");
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("files", "readwrite");
        const store = tx.objectStore("files");
        store.put({ kind: "text", text: JSON.stringify(quiz) }, `quizzes/${id}.json`);
        store.put({ kind: "text", text: JSON.stringify(settings) }, "settings.json");
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("error", () => reject(tx.error));
      });
      db.close();
    },
    {
      quiz: QUIZ,
      settings: { ...JSON.parse(MANUAL_SETTINGS), language, lastQuizId: QUIZ_ID },
      id: QUIZ_ID,
    },
  );
  await page.reload();
  await page.getByTestId("quiz-select").waitFor();
  await page.getByTestId("quiz-select").selectOption(QUIZ_ID);
}

async function openRemoteOperator(page: Page, language: "ru" | "en"): Promise<void> {
  await seedHostQuiz(page, language);
  await page.getByRole("button", { name: language === "ru" ? "Устройства" : "Devices" }).click();
  await expect(page.getByTestId("devices-sheet")).toBeVisible();
  await page.getByTestId("connect-signin").click();
  await expect(page.getByTestId("connect-upload-body")).toBeVisible();
  await page.getByTestId("connect-upload").click();
  await page.waitForURL("**/remote");
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
  await page.getByTestId("remote-tile-0-0").click();
  await expect(page.getByTestId("remote-question-card")).toBeVisible();
}

for (const { locale, language } of LOCALES) {
  test.describe(`connected compactness ${locale}`, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });

    test("Arena audience fits 6 options before and after reveal on projector and phone-sized views", async ({
      browser,
    }) => {
      const sub = `arena-compact-${language}-${crypto.randomUUID()}`;
      const hostCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale });
      await signedInAs(hostCtx, sub);
      const host = await hostCtx.newPage();
      const projectorCtx = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        locale,
        extraHTTPHeaders: {
          "cf-connecting-ip": language === "ru" ? "198.51.100.11" : "198.51.100.12",
        },
      });
      const phoneCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        locale,
        extraHTTPHeaders: {
          "cf-connecting-ip": language === "ru" ? "198.51.100.41" : "198.51.100.42",
        },
      });
      const projector = await projectorCtx.newPage();
      const phone = await phoneCtx.newPage();
      try {
        await seedHostQuiz(host, language);
        await host.getByTestId("arena-host").click();
        await expect(host).toHaveURL(/\/arena\?host=1$/);
        await host.getByTestId("arena-sign-in").click();
        await expect(host.getByTestId("arena-create")).toBeEnabled();
        await expect(host.getByLabel(language === "ru" ? "Набор" : "Quiz")).toBeVisible();
        const importButton = host.getByRole("button", {
          name: language === "ru" ? "Открыть JSON" : "Open JSON",
        });
        await expect(importButton).toBeVisible();
        expect((await importButton.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
        await host.getByTestId("arena-create").click();
        const code = await host.getByTestId("arena-code").innerText();
        const viewerHref = await host.getByTestId("arena-viewer").getAttribute("href");
        if (!viewerHref) throw Error("missing viewer invitation");
        const origin = new URL(host.url()).origin;
        await projector.goto(origin + viewerHref);
        await expect(projector.getByTestId("arena-code")).toHaveText(code);
        await phone.goto("/");
        await phone.getByTestId("arena-enter").click();
        const joinCode = phone.getByTestId("arena-join-code");
        await joinCode.fill(code);
        await expect(joinCode).toHaveValue(code);
        await expect(phone.getByTestId("arena-join")).toBeEnabled();
        await phone.getByTestId("arena-join").click();
        await expect(phone.getByTestId("arena-name")).toBeVisible({ timeout: 45_000 });
        await phone
          .getByTestId("arena-name")
          .fill(language === "ru" ? "Серебряный Лис" : "Silver Fox");
        await phone.getByTestId("arena-rename").click();
        await host.getByTestId("arena-start").click();
        await expect(projector.getByTestId("arena-question")).toBeVisible();
        await phone.getByTestId("arena-option-0").click();
        await expect(phone.getByTestId("arena-stored")).toBeVisible();

        const sizes = [
          { width: 960, height: 540 },
          { width: 1280, height: 720 },
          { width: 390, height: 844 },
        ];
        const expectAudience = async (revealed: boolean): Promise<void> => {
          for (const size of sizes) {
            await projector.setViewportSize(size);
            const info = await projector.evaluate(() => {
              const options = [...document.querySelectorAll<HTMLElement>(".ar-options .ar-option")];
              const last = options.at(-1);
              const rect = last?.getBoundingClientRect();
              return {
                count: options.length,
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
                overflowY: document.documentElement.scrollHeight - window.innerHeight,
                clipped: options.filter((option) => {
                  const box = option.getBoundingClientRect();
                  return (
                    box.width < 1 ||
                    box.height < 44 ||
                    box.left < -1 ||
                    box.right > window.innerWidth + 1
                  );
                }).length,
                lastTop: rect?.top ?? -1,
                lastBottom: rect?.bottom ?? -1,
                docH: document.documentElement.scrollHeight,
              };
            });
            const why = `${size.width}x${size.height} revealed=${String(revealed)} ${JSON.stringify(info)}`;
            expect(info.overflowX, why).toBeLessThanOrEqual(1);
            expect(info.count, why).toBe(6);
            expect(info.clipped, why).toBe(0);
            expect(info.lastTop, why).toBeGreaterThanOrEqual(-1);
            expect(info.lastBottom, why).toBeLessThanOrEqual(info.docH + 1);
            if (size.width >= 960) expect(info.overflowY, why).toBeLessThanOrEqual(1);
            if (info.lastBottom > size.height + 1) {
              await projector.locator(".ar-options .ar-option").last().scrollIntoViewIfNeeded();
              const visible = await projector
                .locator(".ar-options .ar-option")
                .last()
                .boundingBox();
              expect(visible?.y ?? -1, why).toBeGreaterThanOrEqual(0);
              expect((visible?.y ?? 0) + (visible?.height ?? 0), why).toBeLessThanOrEqual(
                size.height + 1,
              );
              await projector.evaluate(() => window.scrollTo(0, 0));
            }
          }
        };

        await expectAudience(false);
        await host.getByTestId("arena-reveal").click();
        await expect(projector.locator('[data-correct="true"]')).toHaveCount(1);
        await expect(projector.locator(".ar-option-dist")).toHaveCount(6);
        await expect(projector.locator(".ar-option-verdict .visually-hidden").first()).toHaveText(
          language === "ru" ? "Верно" : "Correct",
        );
        await expect(projector.locator(".ar-option-verdict svg")).toHaveCount(1);
        const picked = phone.locator(".ar-options .ar-option:has(.ar-option-picked)");
        await expect(picked).toHaveCount(1);
        await expect(picked.locator(".ar-option-picked")).toBeVisible();
        await expect(picked.locator(".ar-option-picked .visually-hidden")).toHaveText(
          language === "ru" ? "Ваш ответ" : "Your answer",
        );
        const pickedVerdict = picked.locator(".ar-option-verdict");
        await expect(pickedVerdict).toHaveCount(1);
        const pickedCorrect = (await picked.getAttribute("data-correct")) === "true";
        const verdictClass = (await pickedVerdict.getAttribute("class")) ?? "";
        expect(verdictClass.includes("is-wrong")).toBe(!pickedCorrect);
        expect(verdictClass.includes("is-correct")).toBe(pickedCorrect);
        await expect(pickedVerdict.locator(".visually-hidden")).toHaveText(
          language === "ru"
            ? pickedCorrect
              ? "Верно"
              : "Неверно"
            : pickedCorrect
              ? "Correct"
              : "Incorrect",
        );
        await expect(projector.locator(".ar-option-picked")).toHaveCount(0);
        await expectAudience(true);
      } finally {
        await hostCtx.close();
        await projectorCtx.close();
        await phoneCtx.close();
      }
    });

    test("remote action bar stays below the scroll area at 390 and 1280", async ({ browser }) => {
      const sub = `remote-compact-${language}-${crypto.randomUUID()}`;
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale });
      await signedInAs(ctx, sub);
      const page = await ctx.newPage();
      try {
        await openRemoteOperator(page, language);
        const header = page.locator(".remote-quiz");
        await expect(header).toHaveAttribute("title", LONG_TITLE);
        await page.getByTestId("remote-timer-start").click();
        await expect(page.getByTestId("remote-timer")).toBeVisible();
        for (const size of [
          { width: 1280, height: 720 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(size);
          await expect(page.locator(".remote-rail")).toHaveCount(size.width >= 900 ? 1 : 0);
          const first = await page.evaluate(() => {
            // oxlint-disable-next-line unicorn/consistent-function-scoping -- browser-side helper
            const rect = (selector: string) => {
              const element = document.querySelector<HTMLElement>(selector);
              if (!element) return null;
              const box = element.getBoundingClientRect();
              return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
            };
            const bar = rect('[data-testid="remote-bar"]');
            const card = rect('[data-testid="remote-question-card"]');
            const cardElement = document.querySelector<HTMLElement>(
              '[data-testid="remote-question-card"]',
            );
            return {
              vh: innerHeight,
              scrollH: document.documentElement.scrollHeight,
              bar,
              card,
              overlap:
                bar && card
                  ? Math.max(0, Math.min(bar.bottom, card.bottom) - Math.max(bar.top, card.top))
                  : -1,
              cardOverflow: cardElement ? getComputedStyle(cardElement).overflowY : "",
            };
          });
          const why = `${size.width}x${size.height} ${JSON.stringify(first)}`;
          expect(first.bar, why).not.toBeNull();
          expect(first.card, why).not.toBeNull();
          expect(first.overlap, why).toBe(0);
          if (!first.bar || !first.card) throw Error(`missing remote boxes: ${why}`);
          expect(first.bar.top, why).toBeGreaterThanOrEqual(first.card.bottom - 1);
          expect(first.cardOverflow, why).toBe("auto");
          expect(first.scrollH, why).toBeLessThanOrEqual(first.vh + 1);
          for (const selector of [".remote-private", '[data-testid="remote-timer"]']) {
            await page
              .locator(selector)
              .evaluate((element) => element.scrollIntoView({ block: "nearest" }));
            const shown = await page.evaluate((target) => {
              const element = document.querySelector<HTMLElement>(target);
              const card = document.querySelector<HTMLElement>(
                '[data-testid="remote-question-card"]',
              );
              const bar = document.querySelector<HTMLElement>('[data-testid="remote-bar"]');
              if (!element || !card || !bar) throw Error("missing remote layout element");
              const box = element.getBoundingClientRect();
              const cardBox = card.getBoundingClientRect();
              const barBox = bar.getBoundingClientRect();
              return {
                top: box.top,
                bottom: box.bottom,
                cardTop: cardBox.top,
                cardBottom: cardBox.bottom,
                barTop: barBox.top,
              };
            }, selector);
            expect(shown.top, `${why} ${selector}`).toBeGreaterThanOrEqual(shown.cardTop - 1);
            expect(shown.bottom, `${why} ${selector}`).toBeLessThanOrEqual(shown.cardBottom + 1);
            expect(shown.bottom, `${why} ${selector}`).toBeLessThanOrEqual(shown.barTop + 1);
          }
        }

        await page.getByTestId("remote-option-0").click();
        await page.getByTestId("remote-lock").click();
        await expect(page.getByTestId("remote-option-correct")).toBeVisible();
        await expect(page.getByTestId("remote-option-picked")).toBeVisible();
        await expect(page.getByTestId("remote-result")).toContainText(
          language === "ru" ? "неверно" : "incorrect",
        );
        const tags = await page.locator(".ro-tag").evaluateAll((elements) =>
          elements.map((element) => ({
            svg: element.querySelectorAll("svg").length,
            hidden: element.querySelector(".visually-hidden")?.textContent?.trim() ?? "",
            directText: [...element.childNodes]
              .filter((node) => node.nodeType === 3 && node.textContent?.trim())
              .map((node) => node.textContent?.trim()),
          })),
        );
        expect(tags).toEqual([
          {
            svg: 1,
            hidden: language === "ru" ? "Выбрали" : "Picked",
            directText: [],
          },
          {
            svg: 1,
            hidden: language === "ru" ? "Верный" : "Correct",
            directText: [],
          },
        ]);
      } finally {
        await ctx.close();
      }
    });
  });
}

const RESULT_FIXTURE = buildSnapshot({
  snapshotId: "d".repeat(32),
  createdAt: 20_000,
  startedAt: 10_000,
  endedAt: 20_000,
  endReason: "host",
  settings: { ...arenaDefaults("competition"), language: "ru" },
  quiz: {
    title: "=Results mobile QA",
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
      nick: "Серебряный Лис",
      genNick: "Серебряный Лис",
      firstQ: 0,
      kicked: false,
      leftQ: null,
      points: 1500,
    },
    {
      pid: "p2",
      nick: "Очень длинное имя",
      genNick: "Очень длинное имя",
      firstQ: 0,
      kicked: false,
      leftQ: null,
      points: 1000,
    },
    {
      pid: "p3",
      nick: "Сверхдлинноеслово",
      genNick: "Сверхдлинноеслово",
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

for (const { locale } of LOCALES) {
  test.describe(`Arena results mobile table ${locale}`, () => {
    test.use({ locale, extraHTTPHeaders: { "Accept-Language": locale } });

    test("scrolls horizontally with whole headers and names at 390 and 320", async ({ page }) => {
      await stubSession(page);
      await page.goto("/");
      await page.getByTestId("arena-host").click();
      await expect(page).toHaveURL(/\/arena\?host=1$/);
      await page.locator('input[type="file"][accept=".json"]').setInputFiles({
        name: "results.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(RESULT_FIXTURE)),
      });
      await expect(page.getByTestId("arena-results")).toBeVisible();
      await page.getByTestId("arena-tab-participants").click();
      const section = page.getByTestId("arena-participants");
      const region = section.locator(".ar-scroll");
      await expect(region).toHaveAttribute("role", "region");
      await expect(region).toHaveAttribute("tabindex", "0");
      for (const size of [
        { width: 390, height: 844 },
        { width: 320, height: 640 },
      ]) {
        await page.setViewportSize(size);
        const info = await section.evaluate((element) => {
          const scroll = element.querySelector<HTMLElement>(".ar-scroll");
          const table = element.querySelector<HTMLTableElement>("table");
          if (!scroll || !table) throw Error("missing results table");
          const cells = [...element.querySelectorAll<HTMLElement>("th, td")];
          const splits: string[] = [];
          for (const cell of cells) {
            const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
              const node = walker.currentNode;
              const text = node.nodeValue ?? "";
              const words = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu;
              let match: RegExpExecArray | null;
              while ((match = words.exec(text))) {
                if (match[0].length < 4) continue;
                const range = document.createRange();
                range.setStart(node, match.index);
                range.setEnd(node, match.index + match[0].length);
                const tops = new Set(
                  [...range.getClientRects()]
                    .filter((rect) => rect.width > 0 && rect.height > 0)
                    .map((rect) => Math.round(rect.top)),
                );
                if (tops.size > 1) splits.push(`${cell.tagName}:${match[0]}`);
              }
            }
          }
          return {
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            scrollOverflowX: scroll.scrollWidth - scroll.clientWidth,
            scrollOverflow: getComputedStyle(scroll).overflowX,
            headerNowrap: [...element.querySelectorAll<HTMLElement>("th")].every(
              (th) => getComputedStyle(th).whiteSpace === "nowrap",
            ),
            nameWrap: [...element.querySelectorAll<HTMLElement>(".ar-name-cell")].every(
              (cell) =>
                getComputedStyle(cell).whiteSpace === "normal" &&
                getComputedStyle(cell).overflowWrap === "normal",
            ),
            splits,
          };
        });
        const why = `${locale} ${size.width}x${size.height} ${JSON.stringify(info)}`;
        expect(info.overflowX, why).toBeLessThanOrEqual(1);
        expect(info.scrollOverflow, why).toBe("auto");
        expect(info.scrollOverflowX, why).toBeGreaterThan(0);
        expect(info.headerNowrap, why).toBe(true);
        expect(info.nameWrap, why).toBe(true);
        expect(info.splits, why).toEqual([]);
        const scrolled = await section.evaluate((element) => {
          const scroll = element.querySelector<HTMLElement>(".ar-scroll");
          if (!scroll) throw Error("missing results table");
          scroll.scrollLeft = scroll.scrollWidth;
          const moved = scroll.scrollLeft;
          scroll.scrollLeft = 0;
          return moved;
        });
        expect(scrolled, why).toBeGreaterThan(0);
      }
    });
  });
}
