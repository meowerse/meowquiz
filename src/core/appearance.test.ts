import { describe, expect, test } from "bun:test";
import {
  parseStageRef,
  quizAppearance,
  roomQuiz,
  stageLook,
  withAppearance,
  type QuizAppearance,
} from "./appearance";
import { contentHash } from "./content-hash";
import { worstContrast } from "./palette";
import {
  cloneQuiz,
  createDemoQuiz,
  isReadOnly,
  parseQuiz,
  serializeQuiz,
  serializeQuizText,
} from "./quiz";
import { refsFromQuiz } from "./rich-text";
import { DEFAULT_SETTINGS, normalizeSettings, serializeSettings } from "./settings";

const HEX = "0123456789abcdef01234567";
const LOOK: QuizAppearance = {
  themeMode: "light",
  backgroundColor: "#101828",
  accentColor: "#ff8a00",
  focusColor: "",
  panelOpacity: 0.7,
  background: `${HEX}.mp4`,
  backgroundDim: 0.8,
};
const DEFAULTS: QuizAppearance = {
  themeMode: "dark",
  backgroundColor: "",
  accentColor: "",
  focusColor: "",
  panelOpacity: 0.96,
  background: "",
  backgroundDim: 0.6,
};
const raw = (appearance: unknown, more: object = {}) =>
  parseQuiz({ schema: 3, title: "L", version: "1.0.0", themes: [], appearance, ...more }, "q");

describe("quiz look document", () => {
  test("round trip is stable and unknown keys and capabilities survive", async () => {
    const quiz = withAppearance(
      raw({ future: 1 }, { requires: ["options-variable"], other: true }),
      LOOK,
    );
    expect(quizAppearance(quiz)).toEqual(LOOK);
    const wire = serializeQuiz(quiz) as unknown as Record<string, unknown>;
    expect(wire["requires"]).toEqual(["options-variable", "appearance-media"]);
    expect(wire["appearance"]).toMatchObject({ future: 1, background: `[[video:${HEX}.mp4]]` });
    expect(isReadOnly(quiz)).toBe(false);
    const again = parseQuiz(JSON.parse(serializeQuizText(quiz)), "q");
    expect(serializeQuizText(again)).toBe(serializeQuizText(quiz));
    expect(serializeQuizText(cloneQuiz(quiz))).toBe(serializeQuizText(quiz));
    expect(await contentHash(serializeQuiz(again))).toBe(await contentHash(wire));

    const removed = serializeQuiz(withAppearance(quiz, null)) as unknown as Record<string, unknown>;
    expect(removed["appearance"]).toBeUndefined();
    expect(removed["requires"]).toEqual(["options-variable"]);
    expect(removed["other"]).toBe(true);
    expect(removed["schema"]).toBe(3);
  });

  test("a schema 2 quiz has no look until one is set; colours need no requires", () => {
    const demo = createDemoQuiz();
    expect(quizAppearance({ schema: 2, extra: { appearance: LOOK } })).toBeNull();
    expect(withAppearance(demo, null)).toBe(demo);
    const colours = withAppearance(demo, { ...LOOK, background: "" });
    expect(colours.schema).toBe(3);
    expect(colours.extra?.["requires"]).toBeUndefined();
    expect(refsFromQuiz(colours)).toEqual(refsFromQuiz(demo));
    expect(demo.extra).toBeUndefined();
    const plain = serializeQuiz(withAppearance(colours, null)) as unknown as Record<
      string,
      unknown
    >;
    expect(plain["requires"]).toBeUndefined();
  });

  test("bad input gives safe defaults and never throws", () => {
    for (const bad of ["x", 1, null, [LOOK]]) expect(quizAppearance(raw(bad))).toBeNull();
    for (const background of [
      `[[img:a.webp]][[img:b.webp]]`,
      `see [[img:a.webp]]`,
      "[[img:../x.webp]]",
      "../x",
      "url(x)",
      `[[video:${HEX.toUpperCase()}.mp4]]`,
      7,
    ]) {
      expect(quizAppearance(raw({ background }))?.background).toBe("");
    }
    expect(
      quizAppearance(
        raw({
          themeMode: "neon",
          backgroundColor: "red;}",
          accentColor: "url(x)",
          focusColor: 3,
          panelOpacity: Number.NaN,
          backgroundDim: "1",
        }),
      ),
    ).toEqual(DEFAULTS);
    expect(quizAppearance(raw({ panelOpacity: 0, backgroundDim: 9 }))).toMatchObject({
      panelOpacity: 0.55,
      backgroundDim: 0.85,
    });
  });

  test("a room copy keeps colours only, or nothing", () => {
    const quiz = withAppearance(raw({ future: `[[video:${HEX}.mp4]]` }), LOOK);
    const kept = roomQuiz(quiz, true);
    expect(refsFromQuiz(kept)).toEqual([]);
    expect(JSON.stringify(serializeQuiz(kept))).not.toContain("[[");
    expect(quizAppearance(kept)).toEqual({ ...LOOK, background: "" });
    expect(roomQuiz(quiz, false).extra).toBeUndefined();
    expect(quizAppearance(quiz)).toEqual(LOOK);
    const demo = createDemoQuiz();
    expect(roomQuiz(demo, true)).toBe(demo);
  });
});

describe("stage look", () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    accentColor: "#112233",
    panelOpacity: 0.6,
    backgroundImage: "wall.webp",
    backgroundDim: 0.5,
  };
  const app = {
    themeMode: "dark",
    backgroundColor: "",
    accentColor: "#112233",
    focusColor: "",
    panelOpacity: 0.6,
    background: "backgrounds/wall.webp",
    backgroundDim: 0.5,
    fromQuiz: false,
  } as const;
  const own = withAppearance(raw({}), { ...DEFAULTS, background: `${HEX}.webm` });

  test("the quiz look wins as a whole only when it exists and the setting is on", () => {
    expect(stageLook(settings, "dark", null)).toEqual(app);
    expect(stageLook(settings, "dark", createDemoQuiz())).toEqual(app);
    expect(stageLook({ ...settings, quizAppearance: false }, "dark", own)).toEqual(app);
    // Nothing from the app settings leaks into the quiz look.
    expect(stageLook(settings, "light", own)).toEqual({
      ...DEFAULTS,
      background: `media/q/${HEX}.webm`,
      fromQuiz: true,
    });
  });

  test("parseStageRef accepts only the media and background folders", () => {
    const account = `accounts/${"a".repeat(32)}/`;
    for (const [value, path, video] of [
      ["wall.webp", "backgrounds/wall.webp", false],
      [`backgrounds/${HEX}.mp4`, `backgrounds/${HEX}.mp4`, true],
      [`media/q1/${HEX}.webm`, `media/q1/${HEX}.webm`, true],
      [`${account}media/Игра/a.png`, `${account}media/Игра/a.png`, false],
    ] as const) {
      expect(parseStageRef(value)).toEqual({ path, video });
    }
    for (const bad of [
      "",
      "../x.webp",
      "media/../a.webp",
      "media/q/sub/a.webp",
      "media/a.webp",
      "quizzes/a.webp",
      "accounts/short/backgrounds/a.webp",
      "/backgrounds/a.webp",
      "backgrounds\\a.webp",
      "C:/backgrounds/a.webp",
      "backgrounds/a.svg",
      "blob:x",
    ]) {
      expect(parseStageRef(bad)).toBeNull();
    }
  });

  test("settings: the switch defaults on and a video background survives", () => {
    expect(normalizeSettings({}).quizAppearance).toBe(true);
    const off = { ...DEFAULT_SETTINGS, quizAppearance: false, backgroundImage: `${HEX}.mp4` };
    expect(normalizeSettings(JSON.parse(serializeSettings(off)))).toEqual(off);
    expect(normalizeSettings({ backgroundImage: "x.mp4" }).backgroundImage).toBe("");
  });

  test("worstContrast falls as the panel and the dimming get weaker", () => {
    const strong = worstContrast({ ...DEFAULTS, panelOpacity: 1 }, 0.85);
    const weak = worstContrast({ ...DEFAULTS, panelOpacity: 0.55 }, 0.5);
    expect(strong).toBeGreaterThanOrEqual(4.5);
    expect(weak).toBeLessThan(strong);
  });
});
