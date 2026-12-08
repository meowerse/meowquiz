import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import type { Question, Quiz } from "../../contracts/quiz";
import { makeId, newSessionId } from "../../core/ids";
import { cloneQuiz, createBlankQuiz, isPlayable, summaryText, validateQuiz } from "../../core/quiz";
import { exportQuizBundle, importQuizBundle, MAX_ARCHIVE } from "../../services/bundles";
import { importLegacyQuiz, MAX_LEGACY_FILE } from "../../services/legacy";
import { importImage, type ImageSize } from "../../services/media";
import { downloadBytes, isTauri, saveExportFile } from "../../services/shell";
import { QuizLibrary, type QuizSummary } from "../../services/library";
import { Button, Card, ConfirmDialog, Eyebrow, IconButton, Notice, RichText } from "../components";
import { insertTokenAt, moveItem, replaceOption } from "../editor-helpers";
import { useServices } from "../services-context";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Не удалось выполнить действие";
}

function fieldKey(
  themeIndex: number,
  questionIndex: number,
  field: "text" | "answer" | "option",
  option?: number,
): string {
  return `${themeIndex}:${questionIndex}:${field}:${option ?? ""}`;
}

export function Editor({ onClose }: { onClose: () => void }) {
  const { storage } = useServices();
  const [library] = useState(() => new QuizLibrary(storage));
  const [summaries, setSummaries] = useState<QuizSummary[]>([]);
  const [draft, setDraft] = useState<Quiz | null>(null);
  const [previousId, setPreviousId] = useState("");
  const [mediaId, setMediaId] = useState("");
  const [activeTheme, setActiveTheme] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{
    message: string;
    tone: "info" | "success" | "danger";
  } | null>(null);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    run: () => void;
  } | null>(null);
  const [pendingImage, setPendingImage] = useState<{
    theme: number;
    question: number;
    field: "text" | "answer" | "option";
    option?: number;
    start?: number;
    end?: number;
  } | null>(null);
  const lastTarget = useRef<{
    theme: number;
    question: number;
    field: "text" | "answer" | "option";
    option?: number;
  } | null>(null);
  const [draggingImage, setDraggingImage] = useState(false);
  const [imageSize, setImageSize] = useState<ImageSize>("m");
  const selection = useRef<{ key: string; start: number; end: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const bundleInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // A target from another theme must not receive a drop after switching.
    lastTarget.current = null;
  }, [activeTheme]);

  const refresh = useCallback(async (): Promise<QuizSummary[]> => {
    const list = await library.list();
    setSummaries(list);
    return list;
  }, [library]);

  const openQuiz = useCallback(
    async (id: string): Promise<void> => {
      const quiz = await library.load(id);
      if (!quiz) return;
      lastTarget.current = null;
      setDraft(cloneQuiz(quiz));
      setPreviousId(id);
      setMediaId(id);
      setActiveTheme(0);
      setDirty(false);
    },
    [library],
  );

  useEffect(() => {
    let active = true;
    void refresh().then((list) => {
      const first = list[0];
      if (active && first) void openQuiz(first.id);
    });
    return () => {
      active = false;
    };
  }, [refresh, openQuiz]);

  const updateDraft = (next: Quiz): void => {
    setDraft(next);
    setDirty(true);
  };

  const updateQuestion = (
    themeIndex: number,
    questionIndex: number,
    updater: (question: Question) => Question,
  ): void => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        themes: current.themes.map((theme, currentTheme) =>
          currentTheme !== themeIndex
            ? theme
            : {
                ...theme,
                questions: theme.questions.map((question, currentQuestion) =>
                  currentQuestion !== questionIndex ? question : updater(question),
                ),
              },
        ),
      };
    });
    setDirty(true);
  };

  const trackCaret =
    (key: string) =>
    (event: { currentTarget: HTMLInputElement | HTMLTextAreaElement }): void => {
      const element = event.currentTarget;
      selection.current = {
        key,
        start: element.selectionStart ?? 0,
        end: element.selectionEnd ?? 0,
      };
      const [theme, question, field, option] = key.split(":");
      lastTarget.current = {
        theme: Number(theme),
        question: Number(question),
        field: field as "text" | "answer" | "option",
        ...(option ? { option: Number(option) } : {}),
      };
    };

  const withCaret = (target: {
    theme: number;
    question: number;
    field: "text" | "answer" | "option";
    option?: number;
  }): typeof target & { start?: number; end?: number } => {
    const key = fieldKey(target.theme, target.question, target.field, target.option);
    const remembered = selection.current;
    if (remembered?.key !== key) return target;
    return { ...target, start: remembered.start, end: remembered.end };
  };

  const save = async (): Promise<void> => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      const saved = await library.save(draft, previousId, previousId ? "" : mediaId);
      setDraft(saved.quiz);
      setPreviousId(saved.id);
      setMediaId(saved.id);
      setDirty(false);
      setNotice({ message: "Набор сохранён", tone: "success" });
      await refresh();
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    } finally {
      setSaving(false);
    }
  };

  const saveRef = useRef<() => void>(() => undefined);
  saveRef.current = () => void save();

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      saveRef.current();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);

  const runNewQuiz = (): void => {
    lastTarget.current = null;
    setDraft(createBlankQuiz());
    setPreviousId("");
    setMediaId(`draft-${newSessionId()}`);
    setActiveTheme(0);
    setDirty(true);
    setNotice({ message: "Новый черновик — заполните вопросы и сохраните", tone: "info" });
  };

  const newQuiz = (): void => {
    if (dirty) {
      setConfirm({
        title: "Создать новый набор?",
        message: "Несохранённые изменения будут потеряны.",
        run: runNewQuiz,
      });
    } else {
      runNewQuiz();
    }
  };

  const removeQuiz = (): void => {
    if (!previousId) return;
    const id = previousId;
    setConfirm({
      title: "Удалить набор?",
      message: `«${draft?.title ?? id}» будет удалён. Это нельзя отменить.`,
      run: () => {
        void library
          .remove(id)
          .then(async () => {
            setDraft(null);
            setPreviousId("");
            setMediaId("");
            setDirty(false);
            setNotice({ message: "Набор удалён", tone: "info" });
            const list = await refresh();
            const first = list[0];
            if (first) await openQuiz(first.id);
          })
          .catch((error: unknown) => setNotice({ message: messageOf(error), tone: "danger" }));
      },
    });
  };

  const duplicate = (): void => {
    if (!previousId) return;
    const sourceId = previousId;
    const run = (): void => {
      void library
        .duplicate(sourceId)
        .then(async (id) => {
          await refresh();
          await openQuiz(id);
          setNotice({ message: "Копия создана", tone: "success" });
        })
        .catch((error: unknown) => setNotice({ message: messageOf(error), tone: "danger" }));
    };
    if (dirty) {
      setConfirm({
        title: "Дублировать сохранённую версию?",
        message: "Несохранённые изменения текущего набора будут потеряны.",
        run,
      });
    } else {
      run();
    }
  };

  const exportBundle = async (): Promise<void> => {
    if (!draft) return;
    try {
      const bundle = await exportQuizBundle(storage, draft, previousId || mediaId);
      if (isTauri()) {
        const path = await saveExportFile(bundle.bytes, bundle.filename);
        setNotice({ message: `Набор сохранён: ${path ?? bundle.filename}`, tone: "success" });
      } else {
        downloadBytes(bundle.bytes, bundle.filename);
        setNotice({ message: "Набор экспортирован в .justquiz", tone: "success" });
      }
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  };

  const onBundleFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const run = async (): Promise<void> => {
      try {
        const isJson = file.name.toLowerCase().endsWith(".json");
        if (file.size === 0 || file.size > (isJson ? MAX_LEGACY_FILE : MAX_ARCHIVE)) {
          throw new Error(
            isJson ? "Файл набора пустой или больше 8 МБ" : "Файл набора пустой или больше 64 МБ",
          );
        }
        if (isJson) {
          const imported = await importLegacyQuiz(library, await file.text(), file.name);
          await refresh();
          await openQuiz(imported.id);
          setNotice({ message: `Импортирован «${imported.title}»`, tone: "success" });
          return;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const imported = await importQuizBundle(storage, library, bytes);
        await refresh();
        await openQuiz(imported.id);
        setNotice({ message: `Импортирован «${imported.quiz.title}»`, tone: "success" });
      } catch (error) {
        setNotice({ message: messageOf(error), tone: "danger" });
      }
    };
    if (dirty) {
      setConfirm({
        title: "Импортировать набор?",
        message: "Несохранённые изменения будут потеряны.",
        run: () => void run(),
      });
    } else {
      await run();
    }
  };

  const insertImageFile = async (
    file: File,
    target: {
      theme: number;
      question: number;
      field: "text" | "answer" | "option";
      option?: number;
      start?: number;
      end?: number;
    },
  ): Promise<void> => {
    if (!draft) return;
    try {
      const imported = await importImage(
        storage,
        mediaId || previousId || makeId(draft.title),
        file,
        imageSize,
      );
      updateQuestion(target.theme, target.question, (question) => {
        if (target.field === "text") {
          return {
            ...question,
            text: insertTokenAt(question.text, imported.token, target.start, target.end),
          };
        }
        if (target.field === "answer" && question.type === "text") {
          return {
            ...question,
            answer: insertTokenAt(question.answer, imported.token, target.start, target.end),
          };
        }
        if (
          target.field === "option" &&
          question.type === "choice" &&
          target.option !== undefined
        ) {
          const current = question.options[target.option] ?? "";
          return {
            ...question,
            options: replaceOption(
              question.options,
              target.option,
              insertTokenAt(current, imported.token, target.start, target.end),
            ),
          };
        }
        return question;
      });
      setNotice({ message: "Изображение добавлено", tone: "success" });
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  };

  const onFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !pendingImage) return;
    const target = pendingImage;
    setPendingImage(null);
    await insertImageFile(file, target);
  };

  const onDropImage = async (event: DragEvent<HTMLElement>): Promise<void> => {
    event.preventDefault();
    setDraggingImage(false);
    const file = event.dataTransfer.files?.[0];
    if (!file || !draft) return;
    if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
      setNotice({ message: "Перетащите изображение PNG, JPEG или WebP", tone: "info" });
      return;
    }
    const remembered = lastTarget.current;
    if (!remembered) {
      setNotice({
        message: "Сначала щёлкните в поле вопроса, ответа или варианта, затем перетащите картинку",
        tone: "info",
      });
      return;
    }
    const targetTheme = draft.themes[remembered.theme];
    const targetQuestion = targetTheme?.questions[remembered.question];
    const option = remembered.option;
    const valid =
      targetQuestion !== undefined &&
      (remembered.field !== "option" ||
        (targetQuestion.type === "choice" &&
          option !== undefined &&
          option >= 0 &&
          option < targetQuestion.options.length)) &&
      (remembered.field !== "answer" || targetQuestion.type === "text");
    if (!valid) {
      lastTarget.current = null;
      setNotice({ message: "Поле изменилось — щёлкните в него ещё раз", tone: "info" });
      return;
    }
    await insertImageFile(file, withCaret(remembered));
  };

  const errors = draft ? validateQuiz(draft) : [];
  const filtered = summaries.filter((summary) =>
    summary.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const theme = draft?.themes[activeTheme] ?? draft?.themes[0] ?? null;

  return (
    <main
      className={`app editor-screen ${draggingImage ? "is-drop-target" : ""}`.trim()}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDraggingImage(true);
      }}
      onDragLeave={(event) => {
        const related = event.relatedTarget;
        if (related instanceof Node && event.currentTarget.contains(related)) return;
        setDraggingImage(false);
      }}
      onDrop={(event) => void onDropImage(event)}
    >
      <header className="toolbar">
        <Button
          variant="ghost"
          icon="back"
          onClick={() => {
            if (dirty) {
              setConfirm({
                title: "Выйти без сохранения?",
                message: "Несохранённые изменения будут потеряны.",
                run: onClose,
              });
            } else {
              onClose();
            }
          }}
        >
          Меню
        </Button>
        <div className="toolbar-title-group">
          <span className="toolbar-title">Редактор</span>
          {draft ? (
            <span className={`badge ${isPlayable(draft) ? "badge-ok" : "badge-warn"}`}>
              {isPlayable(draft) ? "Готов к игре" : "Черновик"}
            </span>
          ) : null}
        </div>
        <div className="toolbar-actions">
          <Button
            variant="primary"
            icon="check"
            onClick={() => void save()}
            disabled={!draft || saving}
            data-testid="editor-save"
          >
            Сохранить
          </Button>
        </div>
      </header>

      {notice ? (
        <Notice
          inline
          message={notice.message}
          tone={notice.tone}
          onDismiss={() => setNotice(null)}
        />
      ) : null}

      <div className="editor-grid">
        <aside className="editor-sidebar" aria-label="Наборы">
          <div className="search-row">
            <input
              className="input"
              type="search"
              placeholder="Поиск набора"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="Поиск набора"
            />
          </div>
          <ul className="quiz-list" data-testid="editor-list">
            {filtered.map((summary) => (
              <li key={summary.id}>
                <button
                  type="button"
                  className={`quiz-list-item ${summary.id === previousId ? "is-active" : ""}`.trim()}
                  onClick={() => {
                    if (dirty && summary.id !== previousId) {
                      setConfirm({
                        title: "Открыть другой набор?",
                        message: "Несохранённые изменения будут потеряны.",
                        run: () => void openQuiz(summary.id),
                      });
                    } else {
                      void openQuiz(summary.id);
                    }
                  }}
                >
                  <span className="quiz-list-title">{summary.title}</span>
                  <span className="quiz-list-meta">
                    {summary.summary}
                    {summary.playable ? "" : " · черновик"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="editor-sidebar-actions">
            <Button variant="secondary" icon="plus" onClick={newQuiz} data-testid="editor-new">
              Новый
            </Button>
            <Button
              variant="ghost"
              icon="copy"
              aria-label="Дублировать набор"
              onClick={duplicate}
              disabled={!previousId}
            >
              Дублировать
            </Button>
            <Button
              variant="ghost"
              icon="trash"
              aria-label="Удалить набор"
              onClick={removeQuiz}
              disabled={!previousId}
            >
              Удалить
            </Button>
            <Button
              variant="ghost"
              icon="upload"
              aria-label="Импортировать набор (.justquiz или старый .json)"
              onClick={() => bundleInput.current?.click()}
            >
              Импортировать
            </Button>
            <Button
              variant="ghost"
              icon="download"
              aria-label="Экспортировать .justquiz"
              onClick={() => void exportBundle()}
              disabled={!draft}
            >
              Экспортировать
            </Button>
          </div>
        </aside>

        <section className="editor-main">
          {draft && theme ? (
            <>
              <Card className="editor-title-card">
                <Eyebrow>Название набора</Eyebrow>
                <input
                  className="input editor-title"
                  value={draft.title}
                  onChange={(event) => updateDraft({ ...draft, title: event.target.value })}
                  aria-label="Название набора"
                  data-testid="editor-title"
                />
                <p className="hint">
                  {summaryText(draft)}
                  {errors.length > 0 ? ` · ошибок: ${errors.length}` : ""}
                </p>
              </Card>

              <div className="theme-tabs">
                <div className="theme-tablist" role="tablist" aria-label="Темы">
                  {draft.themes.map((item, index) => (
                    <button
                      key={index}
                      type="button"
                      role="tab"
                      aria-selected={index === activeTheme}
                      className={`theme-tab ${index === activeTheme ? "is-active" : ""}`.trim()}
                      onClick={() => setActiveTheme(index)}
                    >
                      {item.name || `Тема ${index + 1}`}
                    </button>
                  ))}
                </div>
                <IconButton
                  name="plus"
                  label="Добавить тему"
                  disabled={draft.themes.length >= 10}
                  onClick={() => {
                    const themes = [
                      ...draft.themes,
                      {
                        name: `Тема ${draft.themes.length + 1}`,
                        questions: Array.from({ length: 5 }, (): Question => ({
                          type: "text",
                          text: "",
                          answer: "",
                        })),
                      },
                    ];
                    updateDraft({ ...draft, themes });
                    setActiveTheme(themes.length - 1);
                  }}
                />
              </div>

              <Card className="editor-theme-head">
                <input
                  className="input"
                  value={theme.name}
                  onChange={(event) =>
                    updateDraft({
                      ...draft,
                      themes: draft.themes.map((item, index) =>
                        index === activeTheme ? { ...item, name: event.target.value } : item,
                      ),
                    })
                  }
                  aria-label="Название темы"
                  data-testid="editor-theme-name"
                />
                <Button
                  variant="ghost"
                  icon="chevronLeft"
                  disabled={activeTheme === 0}
                  onClick={() => {
                    lastTarget.current = null;
                    const themes = moveItem(draft.themes, activeTheme, -1);
                    updateDraft({ ...draft, themes });
                    setActiveTheme(Math.max(0, activeTheme - 1));
                  }}
                >
                  Влево
                </Button>
                <Button
                  variant="ghost"
                  icon="chevronRight"
                  disabled={activeTheme >= draft.themes.length - 1}
                  onClick={() => {
                    lastTarget.current = null;
                    const themes = moveItem(draft.themes, activeTheme, 1);
                    updateDraft({ ...draft, themes });
                    setActiveTheme(Math.min(draft.themes.length - 1, activeTheme + 1));
                  }}
                >
                  Вправо
                </Button>
                <Button
                  variant="danger"
                  icon="trash"
                  disabled={draft.themes.length <= 1}
                  onClick={() =>
                    setConfirm({
                      title: "Удалить тему?",
                      message: `Тема «${theme.name}» и все её вопросы будут удалены.`,
                      run: () => {
                        updateDraft({
                          ...draft,
                          themes: draft.themes.filter((_, index) => index !== activeTheme),
                        });
                        setActiveTheme(0);
                      },
                    })
                  }
                >
                  Удалить тему
                </Button>
              </Card>

              <div className="question-list">
                {theme.questions.map((question, questionIndex) => {
                  const label = `Тема ${activeTheme + 1}, вопрос ${questionIndex + 1}`;
                  return (
                    <Card key={questionIndex} className="editor-question">
                      <div className="editor-question-head">
                        <span className="question-number tabular">{questionIndex + 1}</span>
                        <span className="value-chip tabular">{(questionIndex + 1) * 100} б.</span>
                        <div className="type-toggle" role="group" aria-label={`Тип: ${label}`}>
                          <button
                            type="button"
                            className={`type-option ${question.type === "text" ? "is-active" : ""}`.trim()}
                            aria-pressed={question.type === "text"}
                            onClick={() =>
                              updateQuestion(activeTheme, questionIndex, (current) =>
                                current.type === "text"
                                  ? current
                                  : { type: "text", text: current.text, answer: "" },
                              )
                            }
                          >
                            Текст
                          </button>
                          <button
                            type="button"
                            className={`type-option ${question.type === "choice" ? "is-active" : ""}`.trim()}
                            aria-pressed={question.type === "choice"}
                            onClick={() =>
                              updateQuestion(activeTheme, questionIndex, (current) =>
                                current.type === "choice"
                                  ? current
                                  : {
                                      type: "choice",
                                      text: current.text,
                                      options: ["", "", "", ""],
                                      correctIndex: 0,
                                    },
                              )
                            }
                          >
                            Выбор
                          </button>
                        </div>
                        <div className="editor-question-tools">
                          <IconButton
                            name="chevronUp"
                            label="Выше"
                            disabled={questionIndex === 0}
                            onClick={() => {
                              lastTarget.current = null;
                              setDraft({
                                ...draft,
                                themes: draft.themes.map((item, index) =>
                                  index !== activeTheme
                                    ? item
                                    : {
                                        ...item,
                                        questions: moveItem(item.questions, questionIndex, -1),
                                      },
                                ),
                              });
                              setDirty(true);
                            }}
                          />
                          <IconButton
                            name="chevronDown"
                            label="Ниже"
                            disabled={questionIndex >= theme.questions.length - 1}
                            onClick={() => {
                              lastTarget.current = null;
                              setDraft({
                                ...draft,
                                themes: draft.themes.map((item, index) =>
                                  index !== activeTheme
                                    ? item
                                    : {
                                        ...item,
                                        questions: moveItem(item.questions, questionIndex, 1),
                                      },
                                ),
                              });
                              setDirty(true);
                            }}
                          />
                          <IconButton
                            name="trash"
                            label={`Удалить вопрос ${questionIndex + 1}`}
                            disabled={theme.questions.length <= 1}
                            onClick={() =>
                              setConfirm({
                                title: "Удалить вопрос?",
                                message: `${label} будет удалён.`,
                                run: () => {
                                  lastTarget.current = null;
                                  updateDraft({
                                    ...draft,
                                    themes: draft.themes.map((item, index) =>
                                      index !== activeTheme
                                        ? item
                                        : {
                                            ...item,
                                            questions: item.questions.filter(
                                              (_, position) => position !== questionIndex,
                                            ),
                                          },
                                    ),
                                  });
                                },
                              })
                            }
                          />
                        </div>
                      </div>

                      <label className="field">
                        <span className="field-label">Вопрос</span>
                        <textarea
                          className="input textarea"
                          rows={question.type === "text" ? 3 : 2}
                          value={question.text}
                          onChange={(event) =>
                            updateQuestion(activeTheme, questionIndex, (current) => ({
                              ...current,
                              text: event.target.value,
                            }))
                          }
                          onFocus={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                          onSelect={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                          onKeyUp={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                          onClick={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                          data-testid={`editor-question-${questionIndex}`}
                        />
                      </label>
                      {question.text.includes("[[img:") ? (
                        <div className="editor-preview" aria-label="Предпросмотр вопроса">
                          <RichText
                            text={question.text}
                            storage={storage}
                            quizId={mediaId || previousId}
                            zoomable
                          />
                        </div>
                      ) : null}
                      <div className="media-row">
                        <Button
                          variant="ghost"
                          icon="image"
                          onClick={() => {
                            setPendingImage(
                              withCaret({
                                theme: activeTheme,
                                question: questionIndex,
                                field: "text",
                              }),
                            );
                            fileInput.current?.click();
                          }}
                        >
                          Добавить изображение
                        </Button>
                        <div className="size-toggle" role="group" aria-label="Размер изображения">
                          {(["s", "m", "l"] as const).map((size) => (
                            <button
                              key={size}
                              type="button"
                              className={`size-option ${imageSize === size ? "is-active" : ""}`.trim()}
                              aria-pressed={imageSize === size}
                              title={
                                size === "s"
                                  ? "Маленькое, по строке"
                                  : size === "m"
                                    ? "Среднее"
                                    : "Большое"
                              }
                              onClick={() => setImageSize(size)}
                            >
                              {size.toUpperCase()}
                            </button>
                          ))}
                        </div>
                      </div>

                      {question.type === "text" ? (
                        <div className="field">
                          <span className="field-label">Ответ</span>
                          <div className="answer-row">
                            <input
                              className="input"
                              aria-label={`Ответ ${questionIndex + 1}`}
                              value={question.answer}
                              onChange={(event) =>
                                updateQuestion(activeTheme, questionIndex, (current) =>
                                  current.type === "text"
                                    ? { ...current, answer: event.target.value }
                                    : current,
                                )
                              }
                              onFocus={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                              onSelect={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                              onKeyUp={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                              onClick={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                              data-testid={`editor-answer-${questionIndex}`}
                            />
                            <IconButton
                              name="image"
                              label={`Картинка в ответ ${questionIndex + 1}`}
                              onClick={() => {
                                setPendingImage(
                                  withCaret({
                                    theme: activeTheme,
                                    question: questionIndex,
                                    field: "answer",
                                  }),
                                );
                                fileInput.current?.click();
                              }}
                            />
                          </div>
                          {question.answer.includes("[[img:") ? (
                            <div className="editor-preview" aria-label="Предпросмотр ответа">
                              <RichText
                                text={question.answer}
                                storage={storage}
                                quizId={mediaId || previousId}
                                zoomable
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <fieldset className="options-editor">
                          <legend className="field-label">Варианты</legend>
                          {question.options.map((option, optionIndex) => (
                            <div className="option-editor" key={optionIndex}>
                              <div className="option-editor-row">
                                <input
                                  type="radio"
                                  name={`correct-${activeTheme}-${questionIndex}`}
                                  checked={question.correctIndex === optionIndex}
                                  onChange={() =>
                                    updateQuestion(activeTheme, questionIndex, (current) =>
                                      current.type === "choice"
                                        ? { ...current, correctIndex: optionIndex }
                                        : current,
                                    )
                                  }
                                  aria-label={`Верный вариант ${optionIndex + 1}`}
                                />
                                <input
                                  className="input"
                                  value={option}
                                  placeholder={`Вариант ${optionIndex + 1}`}
                                  onChange={(event) =>
                                    updateQuestion(activeTheme, questionIndex, (current) =>
                                      current.type === "choice"
                                        ? {
                                            ...current,
                                            options: replaceOption(
                                              current.options,
                                              optionIndex,
                                              event.target.value,
                                            ),
                                          }
                                        : current,
                                    )
                                  }
                                  onFocus={trackCaret(
                                    fieldKey(activeTheme, questionIndex, "option", optionIndex),
                                  )}
                                  onSelect={trackCaret(
                                    fieldKey(activeTheme, questionIndex, "option", optionIndex),
                                  )}
                                  onKeyUp={trackCaret(
                                    fieldKey(activeTheme, questionIndex, "option", optionIndex),
                                  )}
                                  onClick={trackCaret(
                                    fieldKey(activeTheme, questionIndex, "option", optionIndex),
                                  )}
                                />
                                <IconButton
                                  name="image"
                                  label={`Картинка в вариант ${optionIndex + 1}`}
                                  onClick={() => {
                                    setPendingImage(
                                      withCaret({
                                        theme: activeTheme,
                                        question: questionIndex,
                                        field: "option",
                                        option: optionIndex,
                                      }),
                                    );
                                    fileInput.current?.click();
                                  }}
                                />
                              </div>
                              {option.includes("[[img:") ? (
                                <div
                                  className="editor-preview"
                                  aria-label={`Предпросмотр варианта ${optionIndex + 1}`}
                                >
                                  <RichText
                                    text={option}
                                    storage={storage}
                                    quizId={mediaId || previousId}
                                    zoomable
                                  />
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </fieldset>
                      )}
                      <label className="field">
                        <span className="field-label">Заметка для ведущего</span>
                        <textarea
                          className="input"
                          rows={2}
                          value={question.notes ?? ""}
                          placeholder="Видна только на экране ведущего"
                          onChange={(event) =>
                            updateQuestion(activeTheme, questionIndex, (current) => ({
                              ...current,
                              notes: event.target.value,
                            }))
                          }
                          data-testid={`editor-notes-${activeTheme}-${questionIndex}`}
                        />
                      </label>
                    </Card>
                  );
                })}
              </div>

              <Button
                variant="secondary"
                icon="plus"
                disabled={theme.questions.length >= 10}
                onClick={() =>
                  updateDraft({
                    ...draft,
                    themes: draft.themes.map((item, index) =>
                      index !== activeTheme
                        ? item
                        : {
                            ...item,
                            questions: [...item.questions, { type: "text", text: "", answer: "" }],
                          },
                    ),
                  })
                }
              >
                Добавить вопрос
              </Button>

              {errors.length > 0 ? (
                <Card tone="soft" className="error-list">
                  <Eyebrow>Ошибки</Eyebrow>
                  <ul>
                    {errors.slice(0, 6).map((error, index) => (
                      <li key={index}>{error}</li>
                    ))}
                  </ul>
                  {errors.length > 6 ? <p className="hint">И ещё {errors.length - 6}…</p> : null}
                </Card>
              ) : null}
            </>
          ) : (
            <Card className="editor-empty">
              <p className="muted">Набор не выбран.</p>
              <Button variant="primary" icon="plus" onClick={newQuiz}>
                Новый набор
              </Button>
            </Card>
          )}
        </section>
      </div>

      <input
        ref={fileInput}
        type="file"
        accept=".png,.jpg,.jpeg,.webp,.bmp"
        className="visually-hidden"
        data-testid="question-image-input"
        onChange={(event) => void onFile(event)}
        tabIndex={-1}
        aria-hidden="true"
      />
      <input
        ref={bundleInput}
        type="file"
        accept=".justquiz,.json,application/zip,application/json"
        className="visually-hidden"
        data-testid="bundle-input"
        onChange={(event) => void onBundleFile(event)}
        tabIndex={-1}
        aria-hidden="true"
      />

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        message={confirm?.message ?? ""}
        confirmLabel="Подтвердить"
        onConfirm={() => {
          const action = confirm;
          setConfirm(null);
          action?.run();
        }}
        onCancel={() => setConfirm(null)}
      />
    </main>
  );
}
