/**
 * Built-in demo sets (authored quiz CONTENT, not UI copy: exempt from the i18n guard).
 * Ids are stable per language and the set is only ever seeded into an empty library.
 */
import {
  CURRENT_CONTENT_VERSION,
  type ChoiceQuestion,
  type Quiz,
  type TextQuestion,
} from "../contracts/quiz";

function textQuestion(text: string, answer: string): TextQuestion {
  return { type: "text", text, answer };
}

function choiceQuestion(text: string, options: string[], correctIndex: number): ChoiceQuestion {
  return { type: "choice", text, options, correctIndex };
}

/** Russian built-in demo set. */
export function ruDemoQuiz(): Quiz {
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

/** English built-in demo set: same shape and answer positions as the Russian one. */
export function enDemoQuiz(): Quiz {
  return {
    schema: 2,
    id: "demo-quiz",
    title: "Demo quiz",
    version: CURRENT_CONTENT_VERSION,
    themes: [
      {
        name: "History",
        questions: [
          choiceQuestion(
            "Who was the first person in space?",
            ["Yuri Gagarin", "Neil Armstrong", "Alexei Leonov", "Valentina Tereshkova"],
            0,
          ),
          textQuestion("In what year did Constantinople fall?", "1453"),
          choiceQuestion(
            "Who commanded the Russian army against Napoleon in 1812?",
            ["Kutuzov", "Napoleon", "Barclay", "Suvorov"],
            0,
          ),
          textQuestion('Who wrote "War and Peace"?', "Leo Tolstoy"),
          choiceQuestion(
            "Which city was the capital of Kievan Rus'?",
            ["Kyiv", "Moscow", "Novgorod", "Vladimir"],
            0,
          ),
        ],
      },
      {
        name: "Science",
        questions: [
          choiceQuestion(
            "Which gas is most common in Earth's atmosphere?",
            ["Oxygen", "Nitrogen", "Carbon dioxide", "Argon"],
            1,
          ),
          textQuestion("What is the chemical formula of water?", "H2O"),
          choiceQuestion("How many planets are in the Solar System?", ["8", "9", "7", "10"], 0),
          textQuestion("Which organ pumps blood?", "The heart"),
          choiceQuestion(
            "Which element has the symbol Au?",
            ["Silver", "Aluminium", "Copper", "Gold"],
            3,
          ),
        ],
      },
      {
        name: "Film",
        questions: [
          choiceQuestion(
            'Who directed "The Matrix"?',
            ["Christopher Nolan", "The Wachowskis", "James Cameron", "Ridley Scott"],
            1,
          ),
          textQuestion(
            "Which 1984 film features a cyborg assassin sent back in time?",
            "The Terminator",
          ),
          choiceQuestion(
            "Which film won the Oscar for Best Picture in 2020?",
            ["1917", "Joker", "Parasite", "The Irishman"],
            2,
          ),
          textQuestion("In which country is the Cannes Film Festival held?", "France"),
          choiceQuestion(
            'Who directed "Jurassic Park"?',
            ["George Lucas", "Steven Spielberg", "Robert Zemeckis", "Tim Burton"],
            1,
          ),
        ],
      },
      {
        name: "Geography",
        questions: [
          choiceQuestion(
            "What is the longest river in the world?",
            ["Amazon", "Nile", "Yangtze", "Mississippi"],
            1,
          ),
          textQuestion("What is the capital of Australia?", "Canberra"),
          choiceQuestion(
            "Which ocean is the largest?",
            ["Atlantic", "Indian", "Pacific", "Arctic"],
            2,
          ),
          textQuestion("On which continent is the Sahara Desert?", "Africa"),
          choiceQuestion(
            "Which country has the largest area?",
            ["Canada", "China", "USA", "Russia"],
            3,
          ),
        ],
      },
      {
        name: "Sport",
        questions: [
          choiceQuestion(
            "How many players does a football team have on the pitch?",
            ["11", "10", "12", "9"],
            0,
          ),
          textQuestion("What is a score of 0 called in tennis?", "Love"),
          choiceQuestion("Which sport uses a puck?", ["Ice hockey", "Curling", "Golf", "Rugby"], 0),
          textQuestion("How many rings are on the Olympic flag?", "5"),
          choiceQuestion(
            "Which city hosted the 1980 Summer Olympics?",
            ["Moscow", "Los Angeles", "Montreal", "Seoul"],
            0,
          ),
        ],
      },
    ],
  };
}
