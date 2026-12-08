import {
  CURRENT_CONTENT_VERSION,
  QUIZ_LIMITS,
  type ChoiceQuestion,
  type Question,
  type QuestionWire,
  type Quiz,
  type QuizWire,
  type TextQuestion,
  type Theme,
} from "../contracts/quiz";
import { hasMeaningfulContent } from "./rich-text";
import { cleanText } from "./text";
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

/** Accepts schema 2 and both legacy shapes (numeric type, options in `answer`). */
export function parseQuestion(raw: unknown): Question | null {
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

export function parseTheme(raw: unknown): Theme {
  if (Array.isArray(raw)) {
    const [name, ...questions] = raw;
    return {
      name: asString(name),
      questions: questions.map(parseQuestion).filter((q): q is Question => q !== null),
    };
  }
  if (!isRecord(raw)) return { name: "", questions: [] };
  const questions = Array.isArray(raw.questions) ? raw.questions : [];
  return {
    name: asString(raw.name),
    questions: questions.map(parseQuestion).filter((q): q is Question => q !== null),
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
    quiz.themes = themes.map(parseTheme);
  } else if (Array.isArray(raw)) {
    let start = 0;
    if (typeof raw[0] === "string") {
      quiz.version = raw[0];
      start = 1;
    }
    quiz.themes = raw.slice(start).map(parseTheme);
  }

  if (!cleanText(quiz.title)) quiz.title = idHint;
  return quiz;
}

export function serializeQuestion(question: Question): QuestionWire {
  const notes = question.notes ?? "";
  if (question.type === "choice") {
    return {
      type: "choice",
      text: question.text,
      options: [...question.options],
      correct: question.correctIndex,
      ...(notes ? { notes } : {}),
    };
  }
  return {
    type: "text",
    text: question.text,
    answer: question.answer,
    ...(notes ? { notes } : {}),
  };
}

/** Deterministic wire copy without the runtime `id`. */
export function serializeQuiz(quiz: Quiz): QuizWire {
  return {
    schema: 2,
    title: quiz.title,
    version: quiz.version || CURRENT_CONTENT_VERSION,
    themes: quiz.themes.map((theme) => ({
      name: theme.name,
      questions: theme.questions.map(serializeQuestion),
    })),
  };
}

/** Stable, sorted JSON used for persistence and no-op write detection. */
export function serializeQuizText(quiz: Quiz): string {
  return JSON.stringify(sortValue(serializeQuiz(quiz)));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).toSorted()) sorted[key] = sortValue(value[key]);
  return sorted;
}

export function totalQuestions(quiz: Quiz): number {
  return quiz.themes.reduce((total, theme) => total + theme.questions.length, 0);
}

export function maxQuestionsPerTheme(quiz: Quiz): number {
  return quiz.themes.reduce((max, theme) => Math.max(max, theme.questions.length), 0);
}

export function questionAt(quiz: Quiz, themeIndex: number, questionIndex: number): Question | null {
  const theme = quiz.themes[themeIndex];
  const question = theme?.questions[questionIndex];
  return question ?? null;
}

export function isText(question: Question): question is TextQuestion {
  return question.type === "text";
}

export function isChoice(question: Question): question is ChoiceQuestion {
  return question.type === "choice";
}

export function cloneQuiz(quiz: Quiz): Quiz {
  return {
    ...quiz,
    themes: quiz.themes.map((theme) => ({
      name: theme.name,
      questions: theme.questions.map((question) =>
        question.type === "choice"
          ? { ...question, options: [...question.options] }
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
      if (!hasMeaningfulContent(question.text))
        errors.push(t("val.questionTextMissing", { label }));
      if (question.type === "text") {
        if (!hasMeaningfulContent(question.answer)) errors.push(t("val.answerMissing", { label }));
        return;
      }
      if (question.options.length !== QUIZ_LIMITS.options) {
        errors.push(t("val.optionCount", { label, options: QUIZ_LIMITS.options }));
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
      if (
        !Number.isInteger(question.correctIndex) ||
        question.correctIndex < 0 ||
        question.correctIndex >= question.options.length
      ) {
        errors.push(t("val.correctMissing", { label }));
      }
    });
  });
  return errors;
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
