import {
  CURRENT_CONTENT_VERSION,
  KNOWN_CAPABILITIES,
  MAX_KNOWN_SCHEMA,
  NEW_CONTENT_DISTRIBUTION,
  QUIZ_LIMITS,
  WRITER_CAPABILITIES,
  type ChoiceQuestion,
  type MultiChoiceQuestion,
  type PlayableQuestion,
  type Question,
  type QuestionWire,
  type Quiz,
  type QuizWire,
  type TextQuestion,
  type Theme,
} from "../contracts/quiz";
import { hasMeaningfulContent } from "./rich-text";
import { cleanText, OPTION_LETTERS } from "./text";
import { getLanguage, t, tn, type Language } from "../i18n";
import { enDemoQuiz, ruDemoQuiz } from "./demo-quiz";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function exactInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return fallback;
}

/** Keys of `raw` outside `known`, or undefined when there are none (schema >= 3 passthrough). */
function restOf(
  raw: Record<string, unknown>,
  known: readonly string[],
): Record<string, unknown> | undefined {
  const rest = Object.fromEntries(Object.entries(raw).filter(([key]) => !known.includes(key)));
  return Object.keys(rest).length > 0 ? rest : undefined;
}

const TEXT_KEYS = ["type", "text", "answer", "notes"] as const;
const CHOICE_KEYS = ["type", "text", "options", "correct", "notes"] as const;
const MULTI_KEYS = ["type", "text", "options", "correct", "notes"] as const;

function parseMulti(raw: Record<string, unknown>, legacyOptions: unknown[]): MultiChoiceQuestion {
  const options = (Array.isArray(raw.options) ? raw.options : legacyOptions).map((item) =>
    asString(item),
  );
  const notes = asString(raw.notes);
  const correctIndexes = Array.isArray(raw.correct)
    ? raw.correct.map((item) => exactInt(item, -1))
    : [];
  return {
    type: "multi",
    text: asString(raw.text),
    options,
    correctIndexes,
    ...(notes ? { notes } : {}),
  };
}

function parseChoice(raw: Record<string, unknown>, legacyOptions: unknown[]): ChoiceQuestion {
  const options = (Array.isArray(raw.options) ? raw.options : legacyOptions).map((item) =>
    asString(item),
  );
  const notes = asString(raw.notes);
  return {
    type: "choice",
    text: asString(raw.text),
    options,
    correctIndex: exactInt(raw.correct, -1),
    ...(notes ? { notes } : {}),
  };
}

/**
 * Accepts schema 2 and both legacy shapes (numeric type, options in `answer`).
 * `keep` (quiz schema >= 3) preserves unknown question types and keys verbatim; schema 2
 * parsing stays byte-for-byte what it always was, so no existing document changes its hash.
 */
export function parseQuestion(raw: unknown, keep = false): Question | null {
  if (keep && isRecord(raw)) {
    if (raw.type === "multi") {
      const base = parseMulti(raw, []);
      const extra = restOf(raw, MULTI_KEYS);
      return extra ? { ...base, extra } : base;
    }
    if (raw.type !== "text" && raw.type !== "choice") return { type: "unsupported", raw };
    const base = parseQuestion(raw) as TextQuestion | ChoiceQuestion;
    const extra = restOf(raw, raw.type === "text" ? TEXT_KEYS : CHOICE_KEYS);
    return extra ? { ...base, extra } : base;
  }
  if (Array.isArray(raw)) {
    const text = asString(raw[0]);
    const answer = raw[1];
    if (Array.isArray(answer)) {
      return {
        type: "choice",
        text,
        options: answer.map((item) => asString(item)),
        correctIndex: exactInt(raw[2], -1),
      };
    }
    return { type: "text", text, answer: asString(answer) };
  }
  if (!isRecord(raw)) return null;
  const answer = raw.answer;
  const legacyOptions = Array.isArray(answer) ? answer : [];
  const declared = raw.type;

  let choiceType: boolean;
  if (declared === "choice" || declared === 1) choiceType = true;
  else if (declared === "text" || declared === 0) choiceType = false;
  else if (Array.isArray(answer)) choiceType = true;
  else choiceType = Array.isArray(raw.options);

  if (choiceType) return parseChoice(raw, legacyOptions);
  const notes = asString(raw.notes);
  const text: TextQuestion = {
    type: "text",
    text: asString(raw.text),
    answer: asString(answer),
    ...(notes ? { notes } : {}),
  };
  return text;
}

export function parseTheme(raw: unknown, keep = false): Theme {
  if (Array.isArray(raw)) {
    const [name, ...questions] = raw;
    return {
      name: asString(name),
      questions: questions.map((q) => parseQuestion(q)).filter((q): q is Question => q !== null),
    };
  }
  if (!isRecord(raw)) return { name: "", questions: [] };
  const questions = Array.isArray(raw.questions) ? raw.questions : [];
  const extra = keep ? restOf(raw, ["name", "questions"]) : undefined;
  return {
    name: asString(raw.name),
    questions: questions
      .map((q) => parseQuestion(q, keep))
      .filter((q): q is Question => q !== null),
    ...(extra ? { extra } : {}),
  };
}

/**
 * Parses schema 2 plus the legacy array/dict shapes. Never throws: malformed
 * entries become empty questions and are rejected by `validateQuiz`.
 */
export function parseQuiz(raw: unknown, idHint = ""): Quiz {
  const quiz: Quiz = {
    schema: 2,
    id: idHint,
    title: idHint,
    version: CURRENT_CONTENT_VERSION,
    themes: [],
  };

  if (isRecord(raw)) {
    quiz.id = asString(raw.id, idHint) || idHint;
    quiz.title = asString(raw.title);
    quiz.version = asString(raw.version, CURRENT_CONTENT_VERSION) || CURRENT_CONTENT_VERSION;
    const themes = Array.isArray(raw.themes) ? raw.themes : [];
    const schema = typeof raw.schema === "number" && Number.isInteger(raw.schema) ? raw.schema : 2;
    if (schema > 2) {
      quiz.schema = schema;
      const extra = restOf(raw, ["schema", "id", "title", "version", "themes"]);
      if (extra) quiz.extra = extra;
    }
    quiz.themes = themes.map((theme) => parseTheme(theme, schema > 2));
  } else if (Array.isArray(raw)) {
    let start = 0;
    if (typeof raw[0] === "string") {
      quiz.version = raw[0];
      start = 1;
    }
    quiz.themes = raw.slice(start).map((theme) => parseTheme(theme));
  }

  if (!cleanText(quiz.title)) quiz.title = idHint;
  return quiz;
}

export function serializeQuestion(question: Question): QuestionWire {
  if (question.type === "unsupported") return question.raw as QuestionWire; // schema >= 3 passthrough: opaque by design
  const notes = question.notes ?? "";
  if (question.type === "choice") {
    return {
      ...question.extra,
      type: "choice",
      text: question.text,
      options: [...question.options],
      correct: question.correctIndex,
      ...(notes ? { notes } : {}),
    };
  }
  if (question.type === "multi") {
    return {
      ...question.extra,
      type: "multi",
      text: question.text,
      options: [...question.options],
      correct: [...question.correctIndexes],
      ...(notes ? { notes } : {}),
    };
  }
  return {
    ...question.extra,
    type: "text",
    text: question.text,
    answer: question.answer,
    ...(notes ? { notes } : {}),
  };
}

/** Deterministic wire copy without the runtime `id`. */
export function serializeQuiz(quiz: Quiz): QuizWire {
  const hasMulti = quiz.themes.some((theme) =>
    theme.questions.some((question) => question.type === "multi"),
  );
  return {
    ...quiz.extra,
    schema: hasMulti && quiz.schema < 3 ? 3 : quiz.schema,
    title: quiz.title,
    version: quiz.version || CURRENT_CONTENT_VERSION,
    themes: quiz.themes.map((theme) => ({
      ...theme.extra,
      name: theme.name,
      questions: theme.questions.map(serializeQuestion),
    })),
  };
}

/** Stable, sorted JSON used for persistence and no-op write detection. */
export function serializeQuizText(quiz: Quiz): string {
  return JSON.stringify(sortValue(serializeQuiz(quiz)));
}

/** Can the current editor round-trip every field, including unusual JSON keys? */
export function losslessQuiz(raw: unknown): boolean {
  return JSON.stringify(sortValue(raw)) === serializeQuizText(parseQuiz(raw, "q"));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).toSorted()) sorted[key] = sortValue(value[key]);
  return sorted;
}

export function totalQuestions(quiz: Quiz): number {
  return quiz.themes.reduce((total, theme) => total + theme.questions.length, 0);
}

export function maxQuestionsPerTheme(quiz: Quiz): number {
  return quiz.themes.reduce((max, theme) => Math.max(max, theme.questions.length), 0);
}

/** Unsupported questions are invisible to play: a session can never open one. */
export function questionAt(
  quiz: Quiz,
  themeIndex: number,
  questionIndex: number,
): PlayableQuestion | null {
  const question = quiz.themes[themeIndex]?.questions[questionIndex];
  return question && question.type !== "unsupported" ? question : null;
}

export function isText(question: Question): question is TextQuestion {
  return question.type === "text";
}

export function isChoice(question: Question): question is ChoiceQuestion {
  return question.type === "choice";
}

export function isMulti(question: Question): question is MultiChoiceQuestion {
  return question.type === "multi";
}

function optionLabel(index: number, text: string | undefined): string {
  return `${OPTION_LETTERS[index] ?? String(index + 1)}. ${text ?? ""}`;
}

/** Human-readable answer for host/audience cards; keeps rich-text image tokens intact. */
export function optionAnswerText(question: ChoiceQuestion | MultiChoiceQuestion): string {
  if (question.type === "choice")
    return optionLabel(question.correctIndex, question.options[question.correctIndex]);
  return question.correctIndexes
    .map((index) => optionLabel(index, question.options[index]))
    .join("; ");
}

export function cloneQuiz(quiz: Quiz): Quiz {
  return {
    ...quiz,
    themes: quiz.themes.map((theme) => ({
      ...theme,
      questions: theme.questions.map((question) =>
        question.type === "choice"
          ? { ...question, options: [...question.options] }
          : question.type === "multi"
            ? {
                ...question,
                options: [...question.options],
                correctIndexes: [...question.correctIndexes],
              }
            : { ...question },
      ),
    })),
  };
}

export function summaryText(quiz: Quiz): string {
  const themes = quiz.themes.length;
  const questions = totalQuestions(quiz);
  return `${tn("plural.themes", themes)} · ${tn("plural.questions", questions)}`;
}

/** Structural checks: enough to persist an unfinished draft. */
export function validateStructure(quiz: Quiz): string[] {
  const errors: string[] = [];
  if (!cleanText(quiz.title)) errors.push(t("val.titleMissing"));
  const { minThemes, maxThemes, minQuestions, maxQuestions } = QUIZ_LIMITS;
  if (quiz.themes.length < minThemes || quiz.themes.length > maxThemes) {
    errors.push(t("val.themeCount", { minThemes, maxThemes }));
  }
  quiz.themes.forEach((theme, index) => {
    if (theme.questions.length < minQuestions || theme.questions.length > maxQuestions) {
      errors.push(t("val.questionCount", { index: index + 1, minQuestions, maxQuestions }));
    }
  });
  return errors;
}

/** Full content validation: a playable quiz has every field filled in. */
export function validateQuiz(quiz: Quiz): string[] {
  const errors = validateStructure(quiz);
  if (quiz.schema > MAX_KNOWN_SCHEMA || unknownCapabilities(quiz).length > 0) {
    errors.push(t("val.newerSchema"));
  }
  const seenNames = new Set<string>();
  quiz.themes.forEach((theme, themeIndex) => {
    const name = cleanText(theme.name);
    if (!name) {
      errors.push(t("val.themeNameMissing", { themeIndex: themeIndex + 1 }));
    } else if (seenNames.has(name.toLowerCase())) {
      errors.push(t("val.themeNameDup", { themeIndex: themeIndex + 1, name }));
    } else {
      seenNames.add(name.toLowerCase());
    }

    theme.questions.forEach((question, questionIndex) => {
      const label = t("val.questionLabel", {
        themeIndex: themeIndex + 1,
        questionIndex: questionIndex + 1,
      });
      if (question.type === "unsupported") {
        errors.push(t("val.unsupportedQuestion", { label }));
        return;
      }
      if (!hasMeaningfulContent(question.text))
        errors.push(t("val.questionTextMissing", { label }));
      if (question.type === "text") {
        if (!hasMeaningfulContent(question.answer)) errors.push(t("val.answerMissing", { label }));
        return;
      }
      const { minOptions, maxOptions } = QUIZ_LIMITS;
      if (question.options.length < minOptions || question.options.length > maxOptions) {
        errors.push(t("val.optionRange", { label, min: minOptions, max: maxOptions }));
      }
      const seenOptions = new Set<string>();
      question.options.forEach((option, optionIndex) => {
        const trimmed = option.trim();
        if (!hasMeaningfulContent(option)) {
          errors.push(t("val.optionEmpty", { label, optionIndex: optionIndex + 1 }));
        } else if (seenOptions.has(trimmed.toLowerCase())) {
          errors.push(t("val.optionDup", { label, trimmed }));
        } else {
          seenOptions.add(trimmed.toLowerCase());
        }
      });
      if (question.type === "multi" && quiz.schema < 3) {
        errors.push(t("val.newerSchema"));
      }
      if (question.type === "choice") {
        if (
          !Number.isInteger(question.correctIndex) ||
          question.correctIndex < 0 ||
          question.correctIndex >= question.options.length
        ) {
          errors.push(t("val.correctMissing", { label }));
        }
      } else if (question.correctIndexes.length === 0) {
        errors.push(t("val.multiCorrectMissing", { label }));
      } else {
        const seenCorrect = new Set<number>();
        question.correctIndexes.forEach((index) => {
          if (!Number.isInteger(index) || index < 0 || index >= question.options.length) {
            errors.push(t("val.multiCorrectRange", { label, optionIndex: index + 1 }));
          } else if (seenCorrect.has(index)) {
            errors.push(t("val.multiCorrectDup", { label, optionIndex: index + 1 }));
          } else {
            seenCorrect.add(index);
          }
        });
      }
    });
  });
  return errors;
}

/** Content an older client cannot play: not 4-option choice, or a newer schema. Structural, so a wire doc works too. */
export function usesNewContent(quiz: {
  schema?: number;
  themes: { questions: readonly { type: string; options?: readonly unknown[] }[] }[];
}): boolean {
  return (
    (quiz.schema ?? 2) > 2 ||
    quiz.themes.some((theme) =>
      theme.questions.some(
        (q) =>
          q.type === "unsupported" ||
          q.type === "multi" ||
          (q.type === "choice" && q.options?.length !== 4),
      ),
    )
  );
}

/**
 * Capabilities a document REQUIRES, derived from its CONTENT (not only its declared schema): a writer that
 * lacks one cannot represent the doc and must not overwrite it. Structural, so the server runs it on a stored
 * wire doc. Schema >= 3 `requires` entries count as capabilities too (the writer's own declaration).
 */
export function requiredCapabilities(doc: unknown): Set<string> {
  const quiz = parseQuiz(doc, "q");
  const caps = new Set<string>();
  if (quiz.schema > 2) {
    caps.add("schema-3");
    const declared = quiz.extra?.["requires"];
    if (Array.isArray(declared)) for (const entry of declared) caps.add(String(entry));
  }
  for (const theme of quiz.themes)
    for (const q of theme.questions) {
      if (q.type === "unsupported") caps.add("question-unsupported");
      else if (q.type === "multi") {
        caps.add("question-multiple");
        if (q.options.length !== 4) caps.add("options-variable");
      } else if (q.type === "choice" && q.options.length !== 4) caps.add("options-variable");
    }
  return caps;
}

/** Strict parse of CAPABILITY_HEADER: bounded length, known tokens only, everything else ignored. Used for the downgrade check alone. */
export function parseCapabilityHeader(value: string | null | undefined): Set<string> {
  if (!value || value.length > 256) return new Set();
  return new Set(
    value
      .split(",")
      .map((token) => token.trim())
      .filter((token) => WRITER_CAPABILITIES.includes(token)),
  );
}

/** True while distribution of new-format content is held (see NEW_CONTENT_DISTRIBUTION). Call before any publish or room creation. */
export function distributionHeld(
  quiz: Parameters<typeof usesNewContent>[0],
  enabled: boolean = NEW_CONTENT_DISTRIBUTION,
): boolean {
  return !enabled && usesNewContent(quiz);
}

/** Declared capabilities (schema >= 3 `requires`) this client does not know; a malformed declaration counts as unknown. */
export function unknownCapabilities(quiz: Quiz): string[] {
  const declared = quiz.extra?.["requires"];
  if (declared === undefined) return [];
  if (!Array.isArray(declared)) return ["?"];
  return declared
    .map((entry) => (typeof entry === "string" ? entry : "?"))
    .filter((entry) => !KNOWN_CAPABILITIES.includes(entry));
}

/** True when this client cannot represent the whole quiz: it may be viewed and listed, never edited, played or pushed. */
export function isReadOnly(quiz: Quiz): boolean {
  return (
    quiz.schema > MAX_KNOWN_SCHEMA ||
    unknownCapabilities(quiz).length > 0 ||
    quiz.themes.some((theme) => theme.questions.some((q) => q.type === "unsupported"))
  );
}

export function isPlayable(quiz: Quiz): boolean {
  return validateQuiz(quiz).length === 0;
}

export function createBlankQuiz(title = t("quiz.newTitle")): Quiz {
  return {
    schema: 2,
    id: "",
    title,
    version: CURRENT_CONTENT_VERSION,
    themes: Array.from({ length: 5 }, (_, themeIndex) => ({
      name: t("quiz.themeDefault", { themeIndex: themeIndex + 1 }),
      questions: Array.from({ length: 5 }, (): TextQuestion => ({
        type: "text",
        text: "",
        answer: "",
      })),
    })),
  };
}

/** Built-in demo set in the given language (default: the current UI language). */
export function createDemoQuiz(language: Language = getLanguage()): Quiz {
  return language === "en" ? enDemoQuiz() : ruDemoQuiz();
}
