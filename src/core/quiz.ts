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

function pluralRu(count: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(count) % 100;
  const mod10 = Math.abs(count) % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function summaryText(quiz: Quiz): string {
  const themes = quiz.themes.length;
  const questions = totalQuestions(quiz);
  return `${themes} ${pluralRu(themes, "тема", "темы", "тем")} · ${questions} ${pluralRu(
    questions,
    "вопрос",
    "вопроса",
    "вопросов",
  )}`;
}

/** Structural checks: enough to persist an unfinished draft. */
export function validateStructure(quiz: Quiz): string[] {
  const errors: string[] = [];
  if (!cleanText(quiz.title)) errors.push("Не заполнено название набора");
  const { minThemes, maxThemes, minQuestions, maxQuestions } = QUIZ_LIMITS;
  if (quiz.themes.length < minThemes || quiz.themes.length > maxThemes) {
    errors.push(`В наборе должно быть от ${minThemes} до ${maxThemes} тем`);
  }
  quiz.themes.forEach((theme, index) => {
    if (theme.questions.length < minQuestions || theme.questions.length > maxQuestions) {
      errors.push(`Тема ${index + 1}: должно быть от ${minQuestions} до ${maxQuestions} вопросов`);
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
      errors.push(`Тема ${themeIndex + 1}: не заполнено название темы`);
    } else if (seenNames.has(name.toLowerCase())) {
      errors.push(`Тема ${themeIndex + 1}: название «${name}» уже используется`);
    } else {
      seenNames.add(name.toLowerCase());
    }

    theme.questions.forEach((question, questionIndex) => {
      const label = `Тема ${themeIndex + 1}, вопрос ${questionIndex + 1}`;
      if (!hasMeaningfulContent(question.text)) errors.push(`${label}: пустой текст вопроса`);
      if (question.type === "text") {
        if (!hasMeaningfulContent(question.answer)) errors.push(`${label}: нет ответа`);
        return;
      }
      if (question.options.length !== QUIZ_LIMITS.options) {
        errors.push(`${label}: нужно ровно ${QUIZ_LIMITS.options} варианта ответа`);
      }
      const seenOptions = new Set<string>();
      question.options.forEach((option, optionIndex) => {
        const trimmed = option.trim();
        if (!hasMeaningfulContent(option)) {
          errors.push(`${label}: вариант ${optionIndex + 1} пуст`);
        } else if (seenOptions.has(trimmed.toLowerCase())) {
          errors.push(`${label}: вариант «${trimmed}» повторяется`);
        } else {
          seenOptions.add(trimmed.toLowerCase());
        }
      });
      if (
        !Number.isInteger(question.correctIndex) ||
        question.correctIndex < 0 ||
        question.correctIndex >= question.options.length
      ) {
        errors.push(`${label}: не выбран правильный вариант`);
      }
    });
  });
  return errors;
}

export function isPlayable(quiz: Quiz): boolean {
  return validateQuiz(quiz).length === 0;
}

export function createBlankQuiz(title = "Новый набор"): Quiz {
  return {
    schema: 2,
    id: "",
    title,
    version: CURRENT_CONTENT_VERSION,
    themes: Array.from({ length: 5 }, (_, themeIndex) => ({
      name: `Тема ${themeIndex + 1}`,
      questions: Array.from({ length: 5 }, (): TextQuestion => ({
        type: "text",
        text: "",
        answer: "",
      })),
    })),
  };
}

function textQuestion(text: string, answer: string): TextQuestion {
  return { type: "text", text, answer };
}

function choiceQuestion(text: string, options: string[], correctIndex: number): ChoiceQuestion {
  return { type: "choice", text, options, correctIndex };
}

/** Built-in demo set, playable out of the box. */
export function createDemoQuiz(): Quiz {
  return {
    schema: 2,
    id: "демо-набор",
    title: "Демо-набор",
    version: CURRENT_CONTENT_VERSION,
    themes: [
      {
        name: "История",
        questions: [
          choiceQuestion(
            "Кто был первым космонавтом?",
            ["Юрий Гагарин", "Нил Армстронг", "Алексей Леонов", "Валентина Терешкова"],
            0,
          ),
          textQuestion("В каком году пал Константинополь?", "1453"),
          choiceQuestion(
            "Кто командовал русской армией в 1812 году?",
            ["Кутузов", "Наполеон", "Барклай", "Суворов"],
            0,
          ),
          textQuestion("Кто написал «Войну и мир»?", "Лев Толстой"),
          choiceQuestion(
            "Какой город был столицей Древней Руси?",
            ["Киев", "Москва", "Новгород", "Владимир"],
            0,
          ),
        ],
      },
      {
        name: "Наука",
        questions: [
          choiceQuestion(
            "Какой газ преобладает в атмосфере Земли?",
            ["Кислород", "Азот", "Углекислый газ", "Аргон"],
            1,
          ),
          textQuestion("Химическая формула воды?", "H2O"),
          choiceQuestion("Сколько планет в Солнечной системе?", ["8", "9", "7", "10"], 0),
          textQuestion("Какой орган качает кровь?", "Сердце"),
          choiceQuestion(
            "Символ какого элемента — Au?",
            ["Серебро", "Алюминий", "Медь", "Золото"],
            3,
          ),
        ],
      },
      {
        name: "Кино",
        questions: [
          choiceQuestion(
            "Кто снял «Матрицу»?",
            ["Кристофер Нолан", "Братья Вачовски", "Джеймс Кэмерон", "Ридли Скотт"],
            1,
          ),
          textQuestion("Как звали главного героя «Терминатора»?", "Терминатор"),
          choiceQuestion(
            "Какой фильм получил «Оскар» за лучший фильм в 2020 году?",
            ["1917", "Джокер", "Паразиты", "Ирландец"],
            2,
          ),
          textQuestion("В какой стране проходит Каннский кинофестиваль?", "Франция"),
          choiceQuestion(
            "Кто озвучил Шрека в русской версии?",
            ["Сергей Безруков", "Алексей Серебряков", "Владимир Машков", "Константин Хабенский"],
            1,
          ),
        ],
      },
      {
        name: "География",
        questions: [
          choiceQuestion("Самая длинная река мира?", ["Амазонка", "Нил", "Янцзы", "Миссисипи"], 1),
          textQuestion("Столица Австралии?", "Канберра"),
          choiceQuestion(
            "Какой океан самый большой?",
            ["Атлантический", "Индийский", "Тихий", "Северный Ледовитый"],
            2,
          ),
          textQuestion("На каком материке находится пустыня Сахара?", "Африка"),
          choiceQuestion(
            "Какая страна имеет самую большую площадь?",
            ["Канада", "Китай", "США", "Россия"],
            3,
          ),
        ],
      },
      {
        name: "Спорт",
        questions: [
          choiceQuestion(
            "Сколько игроков в футбольной команде на поле?",
            ["11", "10", "12", "9"],
            0,
          ),
          textQuestion("Как называется теннисный счёт 0?", "Ноль"),
          choiceQuestion(
            "В каком виде спорта используется шайба?",
            ["Хоккей", "Кёрлинг", "Гольф", "Регби"],
            0,
          ),
          textQuestion("Сколько колец на олимпийском флаге?", "5"),
          choiceQuestion(
            "Какой город принимал летние Олимпийские игры 1980 года?",
            ["Москва", "Лос-Анджелес", "Монреаль", "Сеул"],
            0,
          ),
        ],
      },
    ],
  };
}
