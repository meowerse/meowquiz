import { afterEach, describe, expect, test } from "bun:test";
import { isSyncMessage, SYNC_PROTOCOL_VERSION } from "../contracts/sync";
import { isQuizId } from "../core/ids";
import { createDemoQuiz, validateQuiz } from "../core/quiz";
import { GameSession } from "../core/session";
import { DEFAULT_SETTINGS, normalizeSettings, serializeSettings } from "../core/settings";
import { QuizLibrary } from "../services/library";
import { MemoryStorage } from "../services/memory";
import { createSessionView } from "../sync/protocol";
import {
  detectLanguage,
  dictionaries,
  followLanguage,
  getLanguage,
  pluralTables,
  setLanguagePref,
  t,
  tn,
  type Language,
} from "./index";

afterEach(() => {
  followLanguage(null);
  setLanguagePref("ru");
});

const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "").toSorted();

describe("dictionaries", () => {
  test("English has exactly the Russian key set, with the same placeholders", () => {
    const ruKeys = Object.keys(dictionaries.ru).toSorted();
    expect(Object.keys(dictionaries.en).toSorted()).toEqual(ruKeys);
    for (const key of ruKeys) {
      const k = key as keyof typeof dictionaries.ru;
      expect(placeholders(dictionaries.en[k])).toEqual(placeholders(dictionaries.ru[k]));
      expect(dictionaries.en[k].trim().length).toBeGreaterThan(0);
    }
  });

  test("no Cyrillic leaks into the English dictionary (except the language names)", () => {
    const allowed = new Set(["settings.languageRu", "settings.language"]);
    for (const [key, value] of Object.entries(dictionaries.en)) {
      if (allowed.has(key)) continue;
      expect(`${key}: ${/[Ѐ-ӿ]/.test(value)}`).toBe(`${key}: false`);
    }
  });

  test("plural tables have the same keys and every form the language needs", () => {
    expect(Object.keys(pluralTables.en).toSorted()).toEqual(
      Object.keys(pluralTables.ru).toSorted(),
    );
    for (const language of ["ru", "en"] as const) {
      // Counts are integers, so the fractional "other" form is only required where it is a real form.
      const needed = new Intl.PluralRules(language)
        .resolvedOptions()
        .pluralCategories.filter((c) => language === "en" || c !== "other");
      for (const forms of Object.values(pluralTables[language])) {
        for (const category of needed) {
          expect((forms as Record<string, string | undefined>)[category]).toBeTruthy();
        }
        for (const form of Object.values(forms)) expect(form).toContain("{n}");
      }
    }
  });
});

describe("detectLanguage", () => {
  test.each([
    [["ru-RU"], "ru"],
    [["ru"], "ru"],
    [["RU-ru", "en-US"], "ru"],
    [["en-US"], "en"],
    [["de-DE"], "en"],
    [["en-US", "ru"], "en"],
    [["uk-UA"], "en"],
    [[], "en"],
    [undefined, "en"],
  ] as const)("%j -> %s", (languages, expected) => {
    expect(detectLanguage(languages)).toBe(expected as Language);
  });
});

describe("t and tn", () => {
  test("interpolates and follows the language", () => {
    expect(t("team.default", { index: 2 })).toBe("Команда 2");
    setLanguagePref("en");
    expect(getLanguage()).toBe("en");
    expect(t("team.default", { index: 2 })).toBe("Team 2");
    expect(t("err.pickImage")).toBe("Choose an image file");
  });

  test("Russian plural forms", () => {
    const forms = [1, 2, 5, 11, 12, 21, 22, 25, 111].map((n) => tn("plural.quizzes", n));
    expect(forms.map((f) => f.replace(/^\S+\s/, ""))).toEqual([
      "набор",
      "набора",
      "наборов",
      "наборов",
      "наборов",
      "набор",
      "набора",
      "наборов",
      "наборов",
    ]);
  });

  test("English plural forms and number formatting", () => {
    setLanguagePref("en");
    expect(tn("plural.questions", 1)).toBe("1 question");
    expect(tn("plural.questions", 25)).toBe("25 questions");
    expect(tn("plural.themes", 5)).toBe("5 categories");
    expect(tn("plural.files", 1234)).toBe("1,234 files");
  });

  test("Russian and English terminology stay consistent across screens", () => {
    setLanguagePref("ru");
    expect(t("val.newerSchema")).toStartWith("Набор создан");
    expect(t("nav.unknownQuiz")).toBe("Такого набора нет. Открыт список.");
    expect(t("editor.tfReplace")).toContain("Затем отметьте верный вариант.");
    expect(t("editor.hostNote")).toBe("Заметка ведущего");
    expect(t("question.note")).toBe("Заметка ведущего");
    expect(t("question.hostNote")).toBe("Заметка ведущего");
    for (const key of [
      "connect.uploadBody",
      "connect.uploadImages",
      "connect.noQuiz",
      "connect.err.media",
      "connect.err.quiz",
      "menu.quizReadOnly",
      "editor.readOnly",
      "editor.recoverBody",
    ] as const) {
      expect(t(key), key).not.toMatch(/викторин|квиз/i);
    }

    setLanguagePref("en");
    expect(t("question.wrong")).toBe("Incorrect");
    expect(t("verdict.correct")).toBe("Correct");
    expect(t("arenaUi.correct")).toBe("Correct");
    expect(t("arenaUi.incorrect")).toBe("Incorrect");
    expect(t("question.keysVerdict")).toBe("1 - correct · 2 - incorrect");
    expect(t("settings.keyVerdict")).toBe("Correct / incorrect");
    expect(t("rm.multiWrong")).toContain("incorrect");
    expect(t("rm.pickedWrong")).toContain("incorrect");
    expect(t("question.note")).toBe("Host note");
    expect(t("question.hostNote")).toBe("Host note");
  });

  test("the projector follows the host without touching the saved preference", () => {
    setLanguagePref("ru");
    followLanguage("en");
    expect(getLanguage()).toBe("en");
    setLanguagePref("ru");
    expect(getLanguage()).toBe("en");
  });
});

describe("settings", () => {
  test("old settings without a language load as auto", () => {
    expect(normalizeSettings({ schema: 1, themeMode: "light", teamCount: 3 }).language).toBe(
      "auto",
    );
    expect(normalizeSettings({}).language).toBe("auto");
  });

  test("invalid values fall back to auto, valid ones round-trip", () => {
    expect(normalizeSettings({ language: "de" }).language).toBe("auto");
    expect(normalizeSettings({ language: 7 }).language).toBe("auto");
    for (const language of ["auto", "ru", "en"] as const) {
      const saved = serializeSettings({ ...DEFAULT_SETTINGS, language });
      expect(normalizeSettings(JSON.parse(saved)).language).toBe(language);
    }
  });

  test("everything except language is unchanged for an old file", () => {
    const old = JSON.parse(serializeSettings(DEFAULT_SETTINGS)) as Record<string, unknown>;
    delete old["language"];
    expect(normalizeSettings(old)).toEqual(DEFAULT_SETTINGS);
  });
});

describe("demo set", () => {
  test("both languages are playable, keep ids distinct and the same shape", () => {
    const ru = createDemoQuiz("ru");
    const en = createDemoQuiz("en");
    expect(validateQuiz(ru)).toEqual([]);
    expect(validateQuiz(en)).toEqual([]);
    expect(ru.id).toBe("демо-набор");
    expect(en.id).toBe("demo-quiz");
    const shape = (quiz: typeof ru) =>
      quiz.themes.map((theme) =>
        theme.questions.map((q) => (q.type === "choice" ? `c${q.correctIndex}` : "t")),
      );
    expect(shape(en)).toEqual(shape(ru));
    expect(JSON.stringify(en)).not.toMatch(/[Ѐ-ӿ]/);
  });

  test("seeding happens once into an empty library and never on a language switch", async () => {
    const storage = new MemoryStorage();
    setLanguagePref("en");
    const first = await new QuizLibrary(storage).ensureDemo();
    expect(first).toHaveLength(1);
    expect(isQuizId(first[0]?.id ?? "")).toBe(true);

    setLanguagePref("ru");
    const second = await new QuizLibrary(storage).ensureDemo();
    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
  });
});

describe("audience view", () => {
  test("language is the only difference: translation never changes what the audience gets", () => {
    const session = GameSession.create(createDemoQuiz("ru"), ["A", "B"]);
    session.openQuestion(0, 1);
    const make = (language: Language) =>
      createSessionView(
        session,
        7,
        "dark",
        "",
        0.6,
        false,
        "",
        "",
        "",
        null,
        0.96,
        1,
        1_000,
        language,
      );
    const ru = make("ru");
    const en = make("en");
    expect(ru.language).toBe("ru");
    expect(en.language).toBe("en");
    expect({ ...en, language: "ru" }).toEqual(ru);
    // Un-revealed view: answer fields do not exist, in either language.
    for (const view of [ru, en]) {
      expect(view.reveal).toBe(false);
      expect("answerText" in view).toBe(false);
      expect("correctOption" in view).toBe(false);
      expect(JSON.stringify(view)).not.toContain("1453");
    }
  });

  test("a snapshot from an older host without a language is still accepted", () => {
    const session = GameSession.create(createDemoQuiz("ru"), ["A", "B"]);
    const view: Record<string, unknown> = { ...createSessionView(session, 1, "dark") };
    delete view["language"];
    const message = (v: unknown) => ({
      type: "snapshot",
      version: SYNC_PROTOCOL_VERSION,
      epoch: "e",
      sessionId: session.sessionId,
      seq: 1,
      view: v,
    });
    expect(isSyncMessage(message(view))).toBe(true);
    expect(isSyncMessage(message({ ...view, language: "en" }))).toBe(true);
    expect(isSyncMessage(message({ ...view, language: "de" }))).toBe(false);
  });
});
