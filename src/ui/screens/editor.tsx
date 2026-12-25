import { DATA_LAYOUT } from "../../contracts/storage";
import { textOnly } from "../../services/text-only";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { QUIZ_LIMITS, type PlayableQuestion, type Question, type Quiz } from "../../contracts/quiz";
import { makeId, newSessionId } from "../../core/ids";
import {
  cloneQuiz,
  createBlankQuiz,
  createDemoQuiz,
  isPlayable,
  isReadOnly,
  parseQuiz,
  summaryText,
  validateQuiz,
} from "../../core/quiz";
import { withAppearance } from "../../core/appearance";
import { QuizLookEditor, type AppLook, type AttachLookMedia } from "../appearance-fields";
import {
  exportQuizBundle,
  godotCannotPlay,
  importQuizBundle,
  MAX_ARCHIVE,
} from "../../services/bundles";
import { importLegacyQuiz, MAX_LEGACY_FILE } from "../../services/legacy";
import { resolveQuizAliasTarget, resolveStoredQuizId } from "../../services/quiz-aliases";
import { importImage, importVideo, type ImageSize } from "../../services/media";
import { downloadBytes, isTauri, saveExportFile } from "../../services/shell";
import { editorDrafts, type EditorDraft } from "../../services/editor-drafts";
import { QuizLibrary, type QuizSummary } from "../../services/library";
import {
  Button,
  Card,
  ConfirmDialog,
  Eyebrow,
  IconButton,
  Notice,
  RichText,
  useDialogDismiss,
} from "../components";
import { hasMediaToken, plainText, videoRefs } from "../../core/rich-text";
import { graphemeLength, OPTION_LETTERS } from "../../core/text";
import {
  addOption,
  addOptionMulti,
  cryptoInt,
  insertTokenAt,
  moveItem,
  moveOption,
  moveOptionMulti,
  removeOptionAt,
  removeOptionAtMulti,
  replaceOption,
  shuffleOptionsOnce,
  shuffleOptionsOnceMulti,
  toggleCorrectIndex,
  type MultiOptionSet,
  type OptionSet,
} from "../editor-helpers";
import { EditorHistory } from "../editor-history";
import { useServices } from "../services-context";
import type { EditorHandle } from "../../services/library-sync";
import { t } from "../../i18n";
import { nav } from "../navigation-react";
import { useStageFocus } from "../motion";
import { quizRef, quizRefMatches } from "../routes";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : t("op.actionFailed");
}

function fieldKey(
  themeIndex: number,
  questionIndex: number,
  field: "text" | "answer" | "option",
  option?: number,
): string {
  return `${themeIndex}:${questionIndex}:${field}:${option ?? ""}`;
}

/** Soft readability hint for a projector; the document size cap stays the only hard bound. */
const LONG_OPTION_CHARS = 60;

// A deleted cloud quiz keeps its journal key and media, but must save under a fresh uid.
interface DraftSource {
  id: string;
  orphan?: boolean;
}

interface Recovery extends DraftSource {
  held: EditorDraft;
  nextDraft?: "blank" | "demo";
}

function LeaveEditorDialog({
  onCancel,
  onDiscard,
  onSave,
}: {
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const title = useId();
  const message = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = useDialogDismiss(onCancel);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector("button")?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog editor-leave-dialog"
      aria-labelledby={title}
      aria-describedby={message}
      {...dismiss}
    >
      <div className="dialog-panel">
        <h2 className="dialog-title" id={title}>
          {t("editor.leaveTitle")}
        </h2>
        <p className="dialog-message" id={message}>
          {t("editor.leaveBody")}
        </p>
        <div className="dialog-actions">
          <Button variant="ghost" data-testid="editor-leave-cancel" onClick={onCancel}>
            {t("ui.cancel")}
          </Button>
          <Button variant="danger" data-testid="editor-leave-discard" onClick={onDiscard}>
            {t("editor.leaveDiscard")}
          </Button>
          <Button variant="primary" data-testid="editor-leave-save" onClick={onSave}>
            {t("editor.save")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}

const isVideoFile = (file: File): boolean =>
  file.type.startsWith("video/") || /\.(mp4|webm)$/i.test(file.name);

/** Images are removed by deleting their token in the field; a video also gets a button. */
function VideoRemove({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return videoRefs(value).map((file) => (
    <IconButton
      key={file}
      name="trash"
      label={t("editor.removeVideo")}
      data-testid="remove-video"
      onClick={() => onChange(value.replaceAll(`[[video:${file}]]`, "").trim())}
    />
  ));
}

export function Editor({
  onClose,
  initialRef,
  onRoute,
  onUnknown,
  appLook,
}: {
  onClose: () => void;
  /** The app's current look and background, copied when a quiz turns on its own look. */
  appLook?: AppLook;
  /** Opaque ref of the quiz named by the URL (`/editor/:ref`); null on `/library`. */
  initialRef: string | null;
  /** The open quiz changed: keep the URL in step (null = none / a new draft). */
  onRoute: (id: string | null) => void;
  /** The URL names a quiz that does not exist. */
  onUnknown: () => void;
}) {
  // Callbacks by ref: the host re-renders on every route change and must not re-run the opener.
  const routeRef = useRef(onRoute);
  routeRef.current = onRoute;
  const unknownRef = useRef(onUnknown);
  unknownRef.current = onUnknown;
  const { storage, cloud } = useServices();
  // Cloud space: stable uid file names; every save schedules a sync push (spec 2.8).
  const [library] = useState(() => (cloud ? cloud.engine.userLibrary() : new QuizLibrary(storage)));
  // R1: while a cloud quiz is open here the sync engine never writes its file; remote heads wait.
  const handle = useRef<EditorHandle | null>(null);
  const attach = useCallback(
    async (uid: string): Promise<EditorHandle | null> => {
      void handle.current?.release();
      handle.current = cloud ? await cloud.engine.openInEditor(uid) : null;
      return handle.current;
    },
    [cloud],
  );
  // Never awaited: the uid is free at once, but `release()` may then fetch a waiting remote head.
  const detach = useCallback((): void => {
    void handle.current?.release();
    handle.current = null;
  }, []);
  useEffect(() => () => void handle.current?.release(), []);
  const [summaries, setSummaries] = useState<QuizSummary[]>([]);
  const [draft, setDraft] = useState<Quiz | null>(null);
  const [draftStore] = useState(() => editorDrafts(cloud?.key ?? "local"));
  const [history] = useState(() => new EditorHistory());
  const [askToLeave, setAskToLeave] = useState(false);
  const revisionRef = useRef("");
  // Only remove journal contents actually written or recovered by this editor.
  const journal = useRef<{ id: string; quiz: Quiz } | null>(null);
  const clearJournal = useCallback((): boolean => {
    const last = journal.current;
    if (!last) return true;
    try {
      draftStore.clear(last.id, last.quiz);
      journal.current = null;
      return true;
    } catch {
      setDraftStatus("error");
      return false;
    }
  }, [draftStore]);
  /** Only a never-saved quiz has a `draft-` folder; call on explicit discard alone. */
  const discardDraftMedia = useCallback(
    (folder: string): void => {
      // A save in flight may still be copying out of it. A saved quiz can also be named `draft-…`.
      if (!folder.startsWith("draft-") || sourceRef.current.id !== "" || saveRun.current) return;
      void storage.remove(`${DATA_LAYOUT.media}/${makeId(folder)}`).catch(() => undefined);
    },
    [storage],
  );
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [draftStatus, setDraftStatus] = useState<"saving" | "saved" | "error">("saved");
  const [source, setSource] = useState<DraftSource>({ id: "" });
  const previousId = source.orphan ? "" : source.id;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [mediaId, setMediaId] = useState("");
  // Counts opened drafts: per-quiz panel state (errors, a running copy) must not follow a switch.
  const [draftSeq, setDraftSeq] = useState(0);
  const mediaRef = useRef(mediaId);
  mediaRef.current = mediaId;
  const [activeTheme, setActiveTheme] = useState(0);
  const [dirty, setDirty] = useState(false);
  // Synchronous mirror of `dirty` plus an edit counter: a save that finishes after the user typed
  // more must not overwrite the newer draft or clear its dirty flag.
  const dirtyRef = useRef(false);
  const editVer = useRef(0);
  const markDirty = (): void => {
    editVer.current += 1;
    dirtyRef.current = true;
    setDraftStatus("saving");
    setDirty(true);
  };
  const markClean = (): void => {
    dirtyRef.current = false;
    setDirty(false);
  };
  const [notice, setNotice] = useState<{
    message: string;
    tone: "info" | "success" | "danger";
  } | null>(null);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  // One import, duplicate or delete at a time: a repeated click must not add a second copy.
  const fileRunning = useRef(false);
  const [fileBusy, setFileBusy] = useState(false);
  const saveFailed = useRef(false);
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    run: () => void;
  } | null>(null);
  const imagesBlocked = Boolean(cloud && textOnly);
  // Online spaces never carry video, whatever the build.
  const videosBlocked = Boolean(cloud);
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
  const videoInput = useRef<HTMLInputElement>(null);
  const bundleInput = useRef<HTMLInputElement>(null);
  const focusOption = useRef<string | null>(null);
  const [removed, setRemoved] = useState<{
    key: string;
    index: number;
    text: string;
    wasCorrect: boolean;
    theme: number;
    question: number;
  } | null>(null);

  useEffect(() => {
    // Focus follows the option that was added or moved.
    const key = focusOption.current;
    if (!key) return;
    focusOption.current = null;
    document.querySelector<HTMLInputElement>(`[data-option="${key}"]`)?.focus();
  });

  useEffect(() => {
    if (!removed) return;
    const timer = setTimeout(() => setRemoved(null), 5000);
    return () => clearTimeout(timer);
  }, [removed]);

  useEffect(() => {
    // A target from another theme must not receive a drop after switching.
    lastTarget.current = null;
    setRemoved(null); // the remembered option belongs to one quiz position
  }, [activeTheme]);

  const refresh = useCallback(async (): Promise<QuizSummary[]> => {
    const list = await library.list();
    setSummaries(list);
    return list;
  }, [library]);

  const [paused, setPaused] = useState<Recovery | null>(null);
  const [switching, setSwitching] = useState(false);
  useStageFocus("main.editor-screen", switching || fileBusy);
  const changing = useRef(false);
  const openQuiz = useCallback(
    async (id: string): Promise<boolean> => {
      // Cloud: register first and take the text the engine read in its own queue (C1); a separate
      // load() could be older than the hash the engine records.
      if (changing.current) return false;
      changing.current = true;
      setSwitching(true);
      let opened: EditorHandle | null = null;
      try {
        opened = cloud ? await cloud.engine.openInEditor(id) : null;
        let quiz: Quiz | null;
        if (opened) {
          try {
            quiz = opened.text === null ? null : parseQuiz(JSON.parse(opened.text), id);
          } catch {
            quiz = null;
          }
        } else quiz = await library.load(id);
        if (!quiz) {
          // A sync may have deleted the quiz between listing it and opening its handle.
          if (opened?.text === null) {
            try {
              const held = draftStore.read(id);
              if (held) setRecovery({ id, held, orphan: true });
            } catch {
              setDraftStatus("error");
            }
          }
          setNotice({ message: t("editor.openFailed"), tone: "danger" });
          return false;
        }
        if (isReadOnly(quiz)) {
          setNotice({ message: t("editor.readOnly"), tone: "danger" });
          return true;
        }
        const held = draftStore.read(id);
        if (!clearJournal()) return false;
        // Opening another quiz over an unsaved new one was confirmed as discarding it.
        discardDraftMedia(mediaRef.current);
        const old = handle.current;
        handle.current = opened;
        setPaused(null);
        lastTarget.current = null;
        setRemoved(null);
        revisionRef.current = JSON.stringify(quiz);
        if (held && JSON.stringify(held.quiz) !== revisionRef.current) setRecovery({ id, held });
        const initial = cloneQuiz(quiz);
        history.start({ quiz: initial, theme: 0 });
        journal.current = null;
        saveFailed.current = false;
        setDraftStatus("saved");
        setDraft(initial);
        setSource({ id });
        setMediaId(id);
        setDraftSeq((count) => count + 1);
        setActiveTheme(0);
        dirtyRef.current = false;
        setDirty(false);
        routeRef.current(id);
        void old?.release();
        return true;
      } catch {
        setNotice({ message: t("editor.openFailed"), tone: "danger" });
        return false;
      } finally {
        changing.current = false;
        setSwitching(false);
        if (opened && opened !== handle.current) void opened.release();
      }
    },
    [library, cloud, draftStore, history, clearJournal, discardDraftMedia],
  );

  // The URL decides which quiz opens, once; later route changes come from here, not from outside.
  const startRef = useRef(initialRef);
  const cloudSpace = Boolean(cloud);
  // openQuiz changes identity whenever the cloud handle does (every parent render): the opener
  // must run once, or an unrelated re-render would reopen the quiz over the user's edits.
  const openRef = useRef(openQuiz);
  openRef.current = openQuiz;
  useEffect(() => {
    let active = true;
    void refresh().then(async (list) => {
      if (!active) return;
      if (startRef.current !== null) {
        const ref = startRef.current;
        const resolved = await resolveStoredQuizId(storage, ref);
        const wanted =
          (resolved ? list.find((item) => item.id === resolved) : undefined) ??
          list.find((item) => quizRef(item.id) === ref);
        if (wanted) await openRef.current(wanted.id);
        else unknownRef.current();
      }
      // The menu usually opens a saved quiz. Drafts without a list entry still need a way in.
      if (!active || dirtyRef.current) return;
      try {
        const aliasTarget = await resolveQuizAliasTarget(storage, startRef.current ?? "");
        const missing = cloudSpace
          ? draftStore.ids().filter((id) => id && !list.some((item) => item.id === id))
          : [];
        const target =
          (aliasTarget ? missing.find((id) => id === aliasTarget) : undefined) ??
          missing.find((id) => startRef.current !== null && quizRefMatches(id, startRef.current));
        // New has its own button. Give a deleted quiz priority if both drafts exist.
        for (const id of [...(target ? [target] : []), ...missing, ""]) {
          const held = draftStore.read(id);
          if (!held) continue;
          setRecovery((current) => current ?? { id, held, orphan: Boolean(id) });
          break;
        }
      } catch {
        setDraftStatus("error");
      }
    });
    return () => {
      active = false;
    };
  }, [refresh, draftStore, cloudSpace, storage]);

  const updateDraft = (next: Quiz, field?: string): void => {
    if (!draft || paused || changing.current) return;
    history.record({ quiz: draft, theme: activeTheme }, field);
    setDraft(next);
    markDirty();
  };

  const updateQuestion = (
    themeIndex: number,
    questionIndex: number,
    updater: (question: PlayableQuestion) => PlayableQuestion,
    field?: string,
  ): void => {
    if (!draft) return;
    const themes = draft.themes.map((theme, currentTheme) =>
      currentTheme !== themeIndex
        ? theme
        : {
            ...theme,
            questions: theme.questions.map((question, currentQuestion) =>
              currentQuestion !== questionIndex || question.type === "unsupported"
                ? question
                : updater(question),
            ),
          },
    );
    const hasMulti = themes.some((theme) =>
      theme.questions.some((question) => question.type === "multi"),
    );
    updateDraft(
      { ...draft, schema: hasMulti && draft.schema < 3 ? 3 : draft.schema, themes },
      field,
    );
  };

  const moveHistory = (direction: "undo" | "redo" | "reset"): void => {
    if (!draft || saving || recovery) return;
    const next = history.move(direction, { quiz: draft, theme: activeTheme });
    if (!next) return;
    selection.current = null;
    lastTarget.current = null;
    focusOption.current = null;
    setRemoved(null);
    setNotice(null);
    setDraft(next.quiz);
    setActiveTheme(Math.min(next.theme, Math.max(0, next.quiz.themes.length - 1)));
    markDirty();
    // A new quiz still needs its first explicit Save, even at the initial frame.
    if (previousId && history.atStart(next.quiz) && clearJournal()) {
      saveFailed.current = false;
      markClean();
      setDraftStatus("saved");
    }
  };

  /** Every structural option change makes the remembered caret stale (it is positional). */
  const editOptions = (
    questionIndex: number,
    change: (set: OptionSet) => OptionSet,
    focus?: number,
  ): void => {
    selection.current = null;
    lastTarget.current = null;
    updateQuestion(activeTheme, questionIndex, (current) =>
      current.type === "choice"
        ? {
            ...current,
            ...change({ options: current.options, correctIndex: current.correctIndex }),
          }
        : current,
    );
    if (focus !== undefined) focusOption.current = `${activeTheme}:${questionIndex}:${focus}`;
  };

  /** Same as editOptions for both multiple-correct questions. */
  const editMultiOptions = (
    questionIndex: number,
    change: (set: MultiOptionSet) => MultiOptionSet,
    focus?: number,
  ): void => {
    selection.current = null;
    lastTarget.current = null;
    updateQuestion(activeTheme, questionIndex, (current) =>
      current.type === "multi"
        ? {
            ...current,
            ...change({ options: current.options, correctIndexes: current.correctIndexes }),
          }
        : current,
    );
    if (focus !== undefined) focusOption.current = `${activeTheme}:${questionIndex}:${focus}`;
  };

  const removeOption = (questionIndex: number, index: number, question: PlayableQuestion): void => {
    if (question.type !== "choice" && question.type !== "multi") return;
    const text = question.options[index] ?? "";
    if (question.type === "multi") {
      editMultiOptions(
        questionIndex,
        (set) => removeOptionAtMulti(set, index),
        Math.min(index, question.options.length - 2),
      );
    } else {
      editOptions(
        questionIndex,
        (set) => removeOptionAt(set, index),
        Math.min(index, question.options.length - 2),
      );
    }
    setRemoved(
      text.trim()
        ? {
            key: `${activeTheme}:${questionIndex}:${index}`,
            index,
            text,
            wasCorrect:
              question.type === "multi"
                ? question.correctIndexes.includes(index)
                : question.correctIndex === index,
            theme: activeTheme,
            question: questionIndex,
          }
        : null,
    );
  };

  const restoreOption = (): void => {
    if (!removed) return;
    const { index, text, wasCorrect, theme: themeIndex, question: questionIndex } = removed;
    setRemoved(null);
    selection.current = null; // the insert shifts option positions
    lastTarget.current = null;
    updateQuestion(themeIndex, questionIndex, (current) => {
      if (
        (current.type !== "choice" && current.type !== "multi") ||
        current.options.length >= QUIZ_LIMITS.maxOptions
      ) {
        return current;
      }
      const options = [...current.options.slice(0, index), text, ...current.options.slice(index)];
      if (current.type === "multi") {
        const shifted = current.correctIndexes
          .map((item) => (item >= index ? item + 1 : item))
          .toSorted((a, b) => a - b);
        return {
          ...current,
          options,
          correctIndexes: wasCorrect ? [...shifted, index].toSorted((a, b) => a - b) : shifted,
        };
      }
      return {
        ...current,
        options,
        correctIndex: wasCorrect
          ? index
          : current.correctIndex >= index
            ? current.correctIndex + 1
            : current.correctIndex,
      };
    });
  };

  const applyTrueFalse = (questionIndex: number, multi: boolean): void => {
    const options = [t("editor.tfTrue"), t("editor.tfFalse")];
    if (multi) editMultiOptions(questionIndex, () => ({ options, correctIndexes: [] }));
    else editOptions(questionIndex, () => ({ options, correctIndex: -1 }));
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

  // Join repeated explicit saves. Back alone never commits a quiz.
  const saveRun = useRef<Promise<boolean> | null>(null);
  const save = (): Promise<boolean> =>
    (saveRun.current ??= runSave().finally(() => {
      saveRun.current = null;
    }));
  const runSave = async (): Promise<boolean> => {
    if (!draft || recovery || paused || changing.current) return false;
    const startedAt = editVer.current;
    const capturedId = source.id;
    persistNow.current();
    setSaving(true);
    try {
      let saved: { quiz: Quiz; id: string };
      let conflicted = false;
      if (cloud) {
        // R2: re-reads the file hash first; if another writer changed it, the draft becomes a new cloud quiz.
        const result = await cloud.engine.editorSave(handle.current, draft, previousId, mediaId);
        saved = result;
        conflicted = result.conflicted;
        if (conflicted || !previousId) await attach(saved.id);
      } else {
        saved = await library.save(draft, previousId, previousId ? "" : mediaId);
      }
      saveFailed.current = false;
      // The durable quiz write succeeded. Remove only the captured content's recovery copy,
      // including a legacy-migration draft rekeyed to the new id by library.save.
      try {
        draftStore.clear(capturedId, draft);
        if (saved.id !== capturedId) draftStore.clear(saved.id, draft);
      } catch {
        // storage blocked: the durable save still stands
      }
      history.start({ quiz: saved.quiz, theme: activeTheme });
      journal.current = null;
      setRemoved(null);
      revisionRef.current = JSON.stringify(saved.quiz);
      setSource({ id: saved.id });
      setMediaId(saved.id);
      // Typing during the save: keep the newer draft (still dirty); only the saved id carries over.
      if (editVer.current === startedAt) {
        setDraft(saved.quiz);
        markClean();
        setDraftStatus("saved");
      } else {
        // Rename/save may change the uid: immediately move subsequent typing to its new slot.
        const latest = latestDraft.current;
        let draftStored = true;
        if (latest) {
          history.record({ quiz: saved.quiz, theme: activeTheme });
          try {
            draftStore.put(saved.id, {
              quiz: latest,
              revision: revisionRef.current,
              savedAt: Date.now(),
              mediaId: saved.id,
            });
            journal.current = { id: saved.id, quiz: latest };
            // Old key may hold typing flushed during a slow save; latest is now in saved.id.
            if (capturedId !== saved.id) draftStore.remove(capturedId);
          } catch {
            // The durable save already succeeded, but the newer typing has no local copy.
            draftStored = false;
          }
        }
        setDraftStatus(draftStored ? "saved" : "error");
      }
      routeRef.current(saved.id);
      setNotice(
        conflicted
          ? { message: t("library.editorConflictSaved"), tone: "info" }
          : { message: t("editor.saved"), tone: "success" },
      );
      await refresh();
      return true;
    } catch (error) {
      saveFailed.current = true;
      setDraftStatus("error");
      setNotice({
        message:
          error instanceof Error && error.message === "EDITOR_HANDLE_INVALID"
            ? t("editor.openFailed")
            : messageOf(error),
        tone: "danger",
      });
      return false;
    } finally {
      setSaving(false);
    }
  };

  /** Closes the open quiz for real: a deep-linked editor stays mounted on /library. */
  const closeEditor = (): void => {
    detach();
    setPaused(null);
    history.start(null);
    journal.current = null;
    setDraft(null);
    setSource({ id: "" });
    setMediaId("");
    markClean();
    onClose();
  };
  const leaving = useRef(false);
  const leave = async (action: "ask" | "save" | "discard" = "ask"): Promise<void> => {
    if (leaving.current || changing.current || fileRunning.current) return;
    leaving.current = true;
    setAskToLeave(false);
    try {
      if (saveRun.current) await saveRun.current;
      if (dirtyRef.current) {
        if (action === "ask") {
          persistNow.current();
          setAskToLeave(true);
          return;
        }
        if (action === "save") {
          if (!(await save()) || dirtyRef.current) return;
        } else {
          if (!clearJournal()) return;
          // Blur, visibility changes and unmount must not recreate the discarded draft.
          markClean();
          discardDraftMedia(mediaId);
        }
      }
      closeEditor();
    } finally {
      leaving.current = false;
    }
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => {
    nav.setGuard(
      () => dirtyRef.current || fileRunning.current,
      () => void leaveRef.current(),
    );
    return () => nav.setGuard(null);
  }, []);

  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const persistNow = useRef<() => void>(() => undefined);
  persistNow.current = () => {
    if (!dirtyRef.current || !draft || recovery) return;
    try {
      draftStore.put(source.id, {
        quiz: draft,
        revision: revisionRef.current,
        savedAt: Date.now(),
        mediaId,
      });
      journal.current = { id: source.id, quiz: draft };
      setDraftStatus(saveFailed.current ? "error" : "saved");
    } catch {
      setDraftStatus("error");
    }
  };
  useEffect(() => {
    if (!dirty || !draft || recovery) return undefined;
    const timer = setTimeout(() => persistNow.current(), 900);
    return () => clearTimeout(timer);
  }, [draft, dirty, recovery]);

  // The synchronous local journal survives tab discard; unload remains a secondary guard.
  useEffect(() => {
    const flush = (): void => persistNow.current();
    const ask = (event: BeforeUnloadEvent): void => {
      flush();
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    globalThis.addEventListener("beforeunload", ask);
    globalThis.addEventListener("blur", flush);
    document.addEventListener("visibilitychange", flush);
    globalThis.addEventListener("pagehide", flush);
    return () => {
      flush();
      globalThis.removeEventListener("beforeunload", ask);
      globalThis.removeEventListener("blur", flush);
      document.removeEventListener("visibilitychange", flush);
      globalThis.removeEventListener("pagehide", flush);
    };
  }, []);

  const shortcut = useRef<(event: KeyboardEvent) => void>(() => undefined);
  shortcut.current = (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      (!event.ctrlKey && !event.metaKey)
    )
      return;
    const key = event.key.toLowerCase();
    const physical = !["z", "y", "s"].includes(key);
    const undo = key === "z" || (physical && event.code === "KeyZ");
    const redo = key === "y" || (physical && event.code === "KeyY");
    const submit = key === "s" || (physical && event.code === "KeyS");
    if (!undo && !redo && !submit) return;
    if (!submit && event.target instanceof HTMLInputElement && event.target.type === "search")
      return;
    event.preventDefault();
    if (document.querySelector("dialog[open]") || saving || changing.current || paused) return;
    if (fileRunning.current) return;
    if (submit) void save();
    else moveHistory(redo || event.shiftKey ? "redo" : "undo");
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => shortcut.current(event);
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);

  const runNewQuiz = (kind: "blank" | "demo"): void => {
    // Dismissing recovery (Escape, backdrop or Back) never authorises replacing the new slot.
    if (!dirty || source.id) {
      try {
        const held = draftStore.read("");
        if (held) {
          setRecovery({ id: "", held, nextDraft: kind });
          return;
        }
      } catch {
        setDraftStatus("error");
        return;
      }
    }
    lastTarget.current = null;
    setRemoved(null); // the remembered option belongs to one quiz position
    if (!clearJournal()) return;
    discardDraftMedia(mediaId);
    setPaused(null);
    detach();
    revisionRef.current = "";
    const initial = kind === "demo" ? createDemoQuiz() : createBlankQuiz();
    history.start({ quiz: initial, theme: 0 });
    journal.current = null;
    saveFailed.current = false;
    setDraft(initial);
    setSource({ id: "" });
    setMediaId(`draft-${newSessionId()}`);
    setDraftSeq((count) => count + 1);
    setActiveTheme(0);
    markDirty();
    routeRef.current(null);
    setNotice(kind === "demo" ? null : { message: t("editor.newDraft"), tone: "info" });
  };

  const newQuiz = (kind: "blank" | "demo" = "blank"): void => {
    if (dirty) {
      setConfirm({
        title: t("editor.newConfirmTitle"),
        message: t("editor.unsavedLost"),
        run: () => runNewQuiz(kind),
      });
    } else {
      runNewQuiz(kind);
    }
  };

  const fileAction = async (message: string, work: () => Promise<void>): Promise<void> => {
    if (fileRunning.current) return;
    fileRunning.current = true;
    setFileBusy(true);
    setNotice({ message, tone: "info" });
    try {
      // Let the status paint first; the timeout covers a hidden tab, which gets no frames.
      await new Promise<void>((done) => {
        requestAnimationFrame(() => setTimeout(done));
        setTimeout(done, 100);
      });
      await work();
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    } finally {
      fileRunning.current = false;
      setFileBusy(false);
    }
  };

  const removeQuiz = (): void => {
    if (!previousId) return;
    const id = previousId;
    setConfirm({
      title: t("editor.deleteTitle"),
      message: t("editor.deleteBody", { id: draft?.title ?? id }),
      run: () =>
        void fileAction(t("editor.deleting"), async () => {
          await library.remove(id);
          markClean();
          clearJournal();
          detach();
          setDraft(null);
          setSource({ id: "" });
          setMediaId("");
          markClean();
          setNotice({ message: t("editor.deleted"), tone: "info" });
          const list = await refresh();
          const first = list[0];
          if (first) await openQuiz(first.id);
          else routeRef.current(null);
        }),
    });
  };

  const duplicate = (): void => {
    if (!previousId) return;
    const sourceId = previousId;
    const run = (): void =>
      void fileAction(t("editor.duplicating"), async () => {
        const id = await library.duplicate(sourceId);
        await refresh();
        if (await openQuiz(id)) setNotice({ message: t("editor.copied"), tone: "success" });
      });
    if (dirty) {
      setConfirm({
        title: t("editor.duplicateTitle"),
        message: t("editor.duplicateBody"),
        run,
      });
    } else {
      run();
    }
  };

  const exportBundle = async (): Promise<void> => {
    if (!draft) return;
    await fileAction(t("editor.exporting"), async () => {
      const bundle = await exportQuizBundle(storage, draft, previousId || mediaId);
      const warning = godotCannotPlay(draft) ? ` ${t("editor.exportGodot")}` : "";
      const tone = warning ? "info" : "success";
      if (isTauri()) {
        const path = await saveExportFile(bundle.bytes, bundle.filename);
        setNotice({
          message: t("editor.exportedFile", { filename: path ?? bundle.filename }) + warning,
          tone,
        });
      } else {
        downloadBytes(bundle.bytes, bundle.filename);
        setNotice({ message: t("editor.exported") + warning, tone });
      }
    });
  };

  /** An import of newer-format content is kept intact but read-only: say so instead of "imported". */
  const announceImport = async (id: string, title: string): Promise<void> => {
    const saved = await library.load(id);
    setNotice(
      saved && isReadOnly(saved)
        ? { message: t("editor.importedReadOnly", { title }), tone: "danger" }
        : { message: t("editor.imported", { title }), tone: "success" },
    );
  };

  const onBundleFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const run = (): Promise<void> =>
      fileAction(t("editor.importing"), async () => {
        const isJson = file.name.toLowerCase().endsWith(".json");
        if (file.size === 0 || file.size > (isJson ? MAX_LEGACY_FILE : MAX_ARCHIVE)) {
          throw new Error(isJson ? t("editor.fileEmpty8") : t("editor.fileEmpty64"));
        }
        if (isJson) {
          const imported = await importLegacyQuiz(library, await file.text(), file.name);
          await refresh();
          if (await openQuiz(imported.id)) await announceImport(imported.id, imported.title);
          return;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const imported = await importQuizBundle(storage, library, bytes);
        await refresh();
        if (await openQuiz(imported.id)) await announceImport(imported.id, imported.quiz.title);
      });
    if (dirty) {
      setConfirm({
        title: t("editor.importTitle"),
        message: t("editor.unsavedLost"),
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
    if (!draft || saving || changing.current || fileRunning.current || paused) return;
    const startedAt = editVer.current;
    try {
      const video = isVideoFile(file);
      if (video && videosBlocked) throw new Error(t("online.noVideo"));
      if (!video && imagesBlocked) throw new Error(t("online.textOnly"));
      setNotice({ message: t("editor.attaching"), tone: "info" });
      const folder = mediaId || previousId || `draft-${newSessionId()}`;
      const imported = video
        ? await importVideo(storage, folder, file)
        : await importImage(storage, folder, file, imageSize);
      if (latestDraft.current !== draft || startedAt !== editVer.current || saveRun.current) {
        // Names are content hashes: remove only a file this call created and nothing now uses.
        if (
          imported.written &&
          !saveRun.current &&
          !JSON.stringify(latestDraft.current).includes(imported.file)
        ) {
          await storage.remove(imported.path);
        }
        setNotice({ message: t("editor.fieldChanged"), tone: "info" });
        return;
      }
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
          (question.type === "choice" || question.type === "multi") &&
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
      setNotice({
        message: video ? t("editor.videoAdded") : t("editor.imageAdded"),
        tone: "success",
      });
    } catch (error) {
      setNotice({ message: messageOf(error), tone: "danger" });
    }
  };

  /** Same stale-draft rules as `insertImageFile`, for the quiz's own background. */
  const attachLookMedia: AttachLookMedia = async (write, look) => {
    if (!draft || saving || changing.current || paused) return;
    const startedAt = editVer.current;
    const folder = mediaId || previousId || `draft-${newSessionId()}`;
    const imported = await write(folder);
    if (latestDraft.current !== draft || startedAt !== editVer.current || saveRun.current) {
      if (
        imported.written &&
        !saveRun.current &&
        !JSON.stringify(latestDraft.current).includes(imported.file)
      ) {
        await storage.remove(imported.path);
      }
      setNotice({ message: t("editor.fieldChanged"), tone: "info" });
      return;
    }
    if (!mediaId && !previousId) setMediaId(folder);
    updateDraft(withAppearance(draft, look(imported.file)));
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
    if (!file || !draft || fileRunning.current) return;
    if (
      !isVideoFile(file) &&
      !file.type.startsWith("image/") &&
      !/\.(png|jpe?g|webp|bmp)$/i.test(file.name)
    ) {
      setNotice({ message: t("editor.dropImage"), tone: "info" });
      return;
    }
    const remembered = lastTarget.current;
    if (!remembered) {
      setNotice({
        message: t("editor.clickFieldFirst"),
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
        ((targetQuestion.type === "choice" || targetQuestion.type === "multi") &&
          option !== undefined &&
          option >= 0 &&
          option < targetQuestion.options.length)) &&
      (remembered.field !== "answer" || targetQuestion.type === "text");
    if (!valid) {
      lastTarget.current = null;
      setNotice({ message: t("editor.fieldChanged"), tone: "info" });
      return;
    }
    await insertImageFile(file, withCaret(remembered));
  };

  const errors = draft ? validateQuiz(draft) : [];
  const filtered = summaries.filter((summary) =>
    summary.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const theme = draft?.themes[activeTheme] ?? draft?.themes[0] ?? null;
  const themeTabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onThemeTabKey = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    const count = draft?.themes.length ?? 0;
    if (!count) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    let next = -1;
    if (step) next = (index + step + count) % count;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    if (next < 0) return;
    event.preventDefault();
    setActiveTheme(next);
    themeTabRefs.current[next]?.focus();
  };

  return (
    <main
      className={`app editor-screen ${draggingImage ? "is-drop-target" : ""}`.trim()}
      onBlur={() => persistNow.current()}
      onDragOver={(event) => {
        // The look's background picker takes its own files.
        if (event.defaultPrevented) return setDraggingImage(false);
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDraggingImage(true);
      }}
      onDragLeave={(event) => {
        const related = event.relatedTarget;
        if (related instanceof Node && event.currentTarget.contains(related)) return;
        setDraggingImage(false);
      }}
      onDrop={(event) => {
        if (event.defaultPrevented) return setDraggingImage(false);
        if (paused) return event.preventDefault();
        void onDropImage(event);
      }}
    >
      {/* A file action or quiz switch replaces the open quiz: no typing or saving meanwhile.
          The notices stay outside, so screen readers still hear them. */}
      <header className="toolbar" inert={switching || fileBusy}>
        <Button variant="ghost" icon="back" onClick={() => void leave()}>
          {t("board.menu")}
        </Button>
        <div className="toolbar-title-group">
          <span className="toolbar-title">{t("editor.title")}</span>
          {draft ? (
            <span className={`badge ${isPlayable(draft) ? "badge-ok" : "badge-warn"}`}>
              {isPlayable(draft) ? t("editor.ready") : t("editor.draft")}
            </span>
          ) : null}
        </div>
        {draft ? (
          <div className="editor-history" role="group" aria-label={t("editor.history")}>
            <IconButton
              name="undo"
              label={t("editor.undo")}
              aria-keyshortcuts="Control+Z Meta+Z"
              data-testid="editor-undo"
              disabled={saving || !history.canUndo}
              onClick={() => moveHistory("undo")}
            />
            <IconButton
              name="undo"
              label={t("editor.redo")}
              aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
              data-testid="editor-redo"
              disabled={saving || !history.canRedo}
              onClick={() => moveHistory("redo")}
            />
            <IconButton
              name="refresh"
              label={t("editor.reset")}
              data-testid="editor-reset"
              disabled={saving || history.atStart(draft)}
              onClick={() =>
                setConfirm({
                  title: t("editor.resetTitle"),
                  message: t("editor.resetBody"),
                  run: () => moveHistory("reset"),
                })
              }
            />
          </div>
        ) : null}
        <div className="toolbar-actions">
          {draft ? (
            <span role="status" data-testid="editor-draft-status">
              {saving
                ? t("editor.draftSaving")
                : draftStatus === "error"
                  ? t("editor.draftError")
                  : dirty
                    ? t(draftStatus === "saving" ? "editor.unsaved" : "editor.draftSaved")
                    : null}
            </span>
          ) : null}
          {paused ? (
            <Button data-testid="resume-recovery" onClick={() => setRecovery(paused)}>
              {t("editor.recover")}
            </Button>
          ) : draftStatus === "error" ? (
            <Button
              onClick={() => {
                persistNow.current();
                void save();
              }}
            >
              {t("editor.draftRetry")}
            </Button>
          ) : null}
          <Button
            variant="primary"
            icon="check"
            onClick={() => void save()}
            disabled={!draft || saving || Boolean(paused)}
            data-testid="editor-save"
          >
            {t("editor.save")}
          </Button>
        </div>
      </header>

      <div className="editor-feedback">
        <Notice
          inline
          message={switching && !fileBusy ? t("editor.opening") : (notice?.message ?? "")}
          tone={switching && !fileBusy ? "info" : (notice?.tone ?? "info")}
          {...(notice && !(switching && !fileBusy) ? { onDismiss: () => setNotice(null) } : {})}
        />

        <Notice
          inline
          message={
            removed && !fileBusy && !switching
              ? t("editor.optionRemoved", { letter: OPTION_LETTERS[removed.index] ?? "" })
              : ""
          }
          tone="info"
          {...(removed
            ? {
                action: { label: t("editor.restore"), onClick: restoreOption },
                onDismiss: () => setRemoved(null),
              }
            : {})}
        />
      </div>
      <div className="editor-grid" inert={Boolean(paused) || switching || fileBusy}>
        <aside className="editor-sidebar" aria-label={t("editor.quizzes")}>
          <div className="search-row">
            <input
              className="input"
              type="search"
              placeholder={t("editor.search")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label={t("editor.search")}
            />
          </div>
          <ul className="quiz-list" data-testid="editor-list">
            {filtered.map((summary) => (
              <li key={summary.id}>
                <button
                  type="button"
                  className={`quiz-list-item ${summary.id === previousId ? "is-active" : ""}`.trim()}
                  disabled={saving}
                  aria-current={summary.id === previousId ? "true" : undefined}
                  onClick={() => {
                    // Re-selecting the open quiz must not reload it over unsaved edits.
                    if (summary.id === previousId) return;
                    if (dirty) {
                      setConfirm({
                        title: t("editor.openOtherTitle"),
                        message: t("editor.unsavedLost"),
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
                    {summary.playable ? "" : t("editor.draftSuffix")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {!cloud ? (
            <Button
              variant="ghost"
              className="editor-load-demo"
              data-testid="editor-load-demo"
              disabled={saving || fileBusy}
              onClick={() => newQuiz("demo")}
            >
              {t("editor.loadDemo")}
            </Button>
          ) : null}
          <div className="editor-sidebar-actions">
            <Button
              variant="secondary"
              icon="plus"
              onClick={() => newQuiz()}
              disabled={saving || fileBusy}
              data-testid="editor-new"
            >
              {t("editor.new")}
            </Button>
            <Button
              variant="ghost"
              icon="copy"
              aria-label={t("editor.duplicateQuiz")}
              onClick={duplicate}
              disabled={saving || fileBusy || !previousId}
            >
              {t("editor.duplicate")}
            </Button>
            <Button
              variant="ghost"
              icon="trash"
              aria-label={t("editor.deleteQuiz")}
              onClick={removeQuiz}
              disabled={saving || fileBusy || !previousId}
            >
              {t("ui.delete")}
            </Button>
            <Button
              variant="ghost"
              icon="upload"
              aria-label={t("editor.importLabel")}
              onClick={() => bundleInput.current?.click()}
              // Bundle/legacy import always lands in This device (spec 2.6): switch space to import.
              disabled={saving || fileBusy || Boolean(cloud)}
            >
              {t("editor.import")}
            </Button>
            <Button
              variant="ghost"
              icon="download"
              aria-label={t("editor.exportLabel")}
              onClick={() => void exportBundle()}
              disabled={!draft || fileBusy}
            >
              {t("editor.export")}
            </Button>
          </div>
        </aside>

        <section className="editor-main">
          {imagesBlocked ? <p className="field-hint">{t("online.textOnly")}</p> : null}
          {cloud && previousId && cloud.engine.remoteChanged(previousId) ? (
            <p className="field-hint" role="status" data-testid="editor-remote">
              {t("library.editorRemote")}
            </p>
          ) : null}
          {draft && theme ? (
            <>
              <Card className="editor-title-card">
                <Eyebrow>{t("editor.quizTitle")}</Eyebrow>
                <input
                  className="input editor-title"
                  value={draft.title}
                  onChange={(event) =>
                    updateDraft({ ...draft, title: event.target.value }, "title")
                  }
                  aria-label={t("editor.quizTitle")}
                  data-testid="editor-title"
                />
                <p className="hint">
                  {summaryText(draft)}
                  {errors.length > 0
                    ? t("editor.errorsSuffix", { errorsLength: errors.length })
                    : ""}
                </p>
              </Card>

              <QuizLookEditor
                key={draftSeq}
                draft={draft}
                storage={storage}
                folder={mediaId || previousId}
                appLook={appLook}
                blocked={Boolean(cloud)}
                update={updateDraft}
                attach={attachLookMedia}
              />

              <div className="theme-tabs">
                <div className="theme-tablist" role="tablist" aria-label={t("editor.themes")}>
                  {draft.themes.map((item, index) => (
                    <button
                      key={index}
                      type="button"
                      role="tab"
                      id={`editor-theme-tab-${index}`}
                      aria-selected={index === activeTheme}
                      aria-controls="editor-theme-panel"
                      tabIndex={index === activeTheme ? 0 : -1}
                      className={`theme-tab ${index === activeTheme ? "is-active" : ""}`.trim()}
                      ref={(node) => {
                        themeTabRefs.current[index] = node;
                      }}
                      onClick={() => setActiveTheme(index)}
                      onKeyDown={(event) => onThemeTabKey(event, index)}
                    >
                      {item.name || t("editor.themeTab", { index: index + 1 })}
                    </button>
                  ))}
                </div>
                <IconButton
                  name="plus"
                  label={t("editor.addTheme")}
                  disabled={draft.themes.length >= 10}
                  onClick={() => {
                    const themes = [
                      ...draft.themes,
                      {
                        name: t("editor.newThemeName", { themesLength: draft.themes.length + 1 }),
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

              <div
                className="editor-theme-panel"
                id="editor-theme-panel"
                role="tabpanel"
                aria-labelledby={`editor-theme-tab-${activeTheme}`}
              >
                <Card className="editor-theme-head">
                  <input
                    className="input"
                    value={theme.name}
                    onChange={(event) =>
                      updateDraft(
                        {
                          ...draft,
                          themes: draft.themes.map((item, index) =>
                            index === activeTheme ? { ...item, name: event.target.value } : item,
                          ),
                        },
                        `theme:${activeTheme}`,
                      )
                    }
                    aria-label={t("editor.themeName")}
                    data-testid="editor-theme-name"
                  />
                  <Button
                    variant="ghost"
                    icon="chevronLeft"
                    disabled={activeTheme === 0}
                    onClick={() => {
                      lastTarget.current = null;
                      setRemoved(null); // the remembered option belongs to one quiz position
                      const themes = moveItem(draft.themes, activeTheme, -1);
                      updateDraft({ ...draft, themes });
                      setActiveTheme(Math.max(0, activeTheme - 1));
                    }}
                  >
                    {t("editor.moveLeft")}
                  </Button>
                  <Button
                    variant="ghost"
                    icon="chevronRight"
                    disabled={activeTheme >= draft.themes.length - 1}
                    onClick={() => {
                      lastTarget.current = null;
                      setRemoved(null); // the remembered option belongs to one quiz position
                      const themes = moveItem(draft.themes, activeTheme, 1);
                      updateDraft({ ...draft, themes });
                      setActiveTheme(Math.min(draft.themes.length - 1, activeTheme + 1));
                    }}
                  >
                    {t("editor.moveRight")}
                  </Button>
                  <Button
                    variant="danger"
                    icon="trash"
                    disabled={draft.themes.length <= 1}
                    onClick={() =>
                      setConfirm({
                        title: t("editor.deleteThemeTitle"),
                        message: t("editor.deleteThemeBody", { name: theme.name }),
                        run: () => {
                          updateDraft({
                            ...draft,
                            themes: draft.themes.filter((_, index) => index !== activeTheme),
                          });
                          setRemoved(null);
                          setActiveTheme(0);
                        },
                      })
                    }
                  >
                    {t("editor.deleteTheme")}
                  </Button>
                </Card>

                <div className="question-list">
                  {theme.questions.map((question, questionIndex) => {
                    if (question.type === "unsupported") return null; // read-only quizzes never open here
                    const label = t("editor.questionLabel", {
                      activeTheme: activeTheme + 1,
                      questionIndex: questionIndex + 1,
                    });
                    return (
                      <Card key={questionIndex} className="editor-question">
                        <div className="editor-question-head">
                          <span className="question-number tabular">
                            <span className="visually-hidden">{t("editor.question")} </span>
                            {questionIndex + 1}
                          </span>
                          <span className="value-chip tabular">
                            {t("ui.pointsShort", { value: (questionIndex + 1) * 100 })}
                          </span>
                          <div
                            className="type-toggle"
                            role="group"
                            aria-label={t("editor.typeLabel", { label })}
                          >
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
                              {t("editor.typeText")}
                            </button>
                            <button
                              type="button"
                              className={`type-option ${question.type === "choice" ? "is-active" : ""}`.trim()}
                              aria-pressed={question.type === "choice"}
                              onClick={() =>
                                updateQuestion(activeTheme, questionIndex, (current) =>
                                  current.type === "choice"
                                    ? current
                                    : current.type === "multi"
                                      ? {
                                          type: "choice",
                                          text: current.text,
                                          options: [...current.options],
                                          correctIndex: current.correctIndexes[0] ?? 0,
                                        }
                                      : {
                                          type: "choice",
                                          text: current.text,
                                          options: ["", "", "", ""],
                                          correctIndex: 0,
                                        },
                                )
                              }
                            >
                              {t("editor.typeChoice")}
                            </button>
                            <button
                              type="button"
                              className={`type-option ${question.type === "multi" ? "is-active" : ""}`.trim()}
                              aria-pressed={question.type === "multi"}
                              onClick={() =>
                                updateQuestion(activeTheme, questionIndex, (current) =>
                                  current.type === "multi"
                                    ? current
                                    : current.type === "choice"
                                      ? {
                                          type: "multi",
                                          text: current.text,
                                          options: [...current.options],
                                          correctIndexes:
                                            current.correctIndex >= 0 &&
                                            current.correctIndex < current.options.length
                                              ? [current.correctIndex]
                                              : [],
                                        }
                                      : {
                                          type: "multi",
                                          text: current.text,
                                          options: ["", "", "", ""],
                                          correctIndexes: [],
                                        },
                                )
                              }
                            >
                              {t("editor.typeMulti")}
                            </button>
                          </div>
                          <div className="editor-question-tools">
                            <IconButton
                              name="chevronUp"
                              label={t("editor.moveUp")}
                              disabled={questionIndex === 0}
                              onClick={() => {
                                lastTarget.current = null;
                                setRemoved(null); // the remembered option belongs to one quiz position
                                updateDraft({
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
                              }}
                            />
                            <IconButton
                              name="chevronDown"
                              label={t("editor.moveDown")}
                              disabled={questionIndex >= theme.questions.length - 1}
                              onClick={() => {
                                lastTarget.current = null;
                                setRemoved(null); // the remembered option belongs to one quiz position
                                updateDraft({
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
                              }}
                            />
                            <IconButton
                              name="trash"
                              label={t("editor.deleteQuestionN", {
                                questionIndex: questionIndex + 1,
                              })}
                              disabled={theme.questions.length <= 1}
                              onClick={() =>
                                setConfirm({
                                  title: t("editor.deleteQuestionTitle"),
                                  message: t("editor.deleteQuestionBody", { label }),
                                  run: () => {
                                    lastTarget.current = null;
                                    setRemoved(null); // the remembered option belongs to one quiz position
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
                          <span className="field-label">{t("editor.question")}</span>
                          <textarea
                            className="input textarea"
                            rows={question.type === "text" ? 3 : 2}
                            value={question.text}
                            onChange={(event) =>
                              updateQuestion(
                                activeTheme,
                                questionIndex,
                                (current) => ({
                                  ...current,
                                  text: event.target.value,
                                }),
                                fieldKey(activeTheme, questionIndex, "text"),
                              )
                            }
                            onFocus={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                            onSelect={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                            onKeyUp={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                            onClick={trackCaret(fieldKey(activeTheme, questionIndex, "text"))}
                            data-testid={`editor-question-${questionIndex}`}
                          />
                        </label>
                        {hasMediaToken(question.text) ? (
                          <div className="editor-preview" aria-label={t("editor.questionPreview")}>
                            <RichText
                              text={question.text}
                              storage={storage}
                              quizId={mediaId || previousId}
                              zoomable
                            />
                            <VideoRemove
                              value={question.text}
                              onChange={(text) =>
                                updateQuestion(activeTheme, questionIndex, (current) => ({
                                  ...current,
                                  text,
                                }))
                              }
                            />
                          </div>
                        ) : null}
                        <div className="media-row">
                          <IconButton
                            name="image"
                            disabled={imagesBlocked}
                            label={t("editor.addImage")}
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
                          />
                          <IconButton
                            name="video"
                            disabled={videosBlocked}
                            label={t("editor.addVideo")}
                            onClick={() => {
                              setPendingImage(
                                withCaret({
                                  theme: activeTheme,
                                  question: questionIndex,
                                  field: "text",
                                }),
                              );
                              videoInput.current?.click();
                            }}
                          />
                          <div
                            className="size-toggle"
                            role="group"
                            aria-label={t("editor.imageSize")}
                          >
                            {(["s", "m", "l"] as const).map((size) => (
                              <button
                                key={size}
                                type="button"
                                className={`size-option ${imageSize === size ? "is-active" : ""}`.trim()}
                                aria-pressed={imageSize === size}
                                title={
                                  size === "s"
                                    ? t("editor.sizeSmall")
                                    : size === "m"
                                      ? t("editor.sizeMedium")
                                      : t("editor.sizeLarge")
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
                            <span className="field-label">{t("editor.answer")}</span>
                            <div className="answer-row">
                              <input
                                className="input"
                                aria-label={t("editor.answerN", {
                                  questionIndex: questionIndex + 1,
                                })}
                                value={question.answer}
                                onChange={(event) =>
                                  updateQuestion(
                                    activeTheme,
                                    questionIndex,
                                    (current) =>
                                      current.type === "text"
                                        ? { ...current, answer: event.target.value }
                                        : current,
                                    fieldKey(activeTheme, questionIndex, "answer"),
                                  )
                                }
                                onFocus={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                                onSelect={trackCaret(
                                  fieldKey(activeTheme, questionIndex, "answer"),
                                )}
                                onKeyUp={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                                onClick={trackCaret(fieldKey(activeTheme, questionIndex, "answer"))}
                                data-testid={`editor-answer-${questionIndex}`}
                              />
                              <IconButton
                                name="image"
                                disabled={imagesBlocked}
                                label={t("editor.answerImageN", {
                                  questionIndex: questionIndex + 1,
                                })}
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
                              <IconButton
                                name="video"
                                disabled={videosBlocked}
                                label={t("editor.answerVideoN", {
                                  questionIndex: questionIndex + 1,
                                })}
                                onClick={() => {
                                  setPendingImage(
                                    withCaret({
                                      theme: activeTheme,
                                      question: questionIndex,
                                      field: "answer",
                                    }),
                                  );
                                  videoInput.current?.click();
                                }}
                              />
                            </div>
                            {hasMediaToken(question.answer) ? (
                              <div
                                className="editor-preview"
                                aria-label={t("editor.answerPreview")}
                              >
                                <RichText
                                  text={question.answer}
                                  storage={storage}
                                  quizId={mediaId || previousId}
                                  zoomable
                                />
                                <VideoRemove
                                  value={question.answer}
                                  onChange={(answer) =>
                                    updateQuestion(activeTheme, questionIndex, (current) =>
                                      current.type === "text" ? { ...current, answer } : current,
                                    )
                                  }
                                />
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          <fieldset className="options-editor">
                            <legend className="field-label">{t("editor.options")}</legend>
                            {question.type === "multi" ? (
                              <p className="field-hint">{t("editor.multiHint")}</p>
                            ) : null}
                            {question.options.map((option, optionIndex) => (
                              <div className="option-editor" key={optionIndex}>
                                <div className="option-editor-row">
                                  <label className="option-choice">
                                    <input
                                      type={question.type === "multi" ? "checkbox" : "radio"}
                                      name={
                                        question.type === "multi"
                                          ? undefined
                                          : `correct-${activeTheme}-${questionIndex}`
                                      }
                                      checked={
                                        question.type === "multi"
                                          ? question.correctIndexes.includes(optionIndex)
                                          : question.correctIndex === optionIndex
                                      }
                                      onChange={() =>
                                        question.type === "multi"
                                          ? editMultiOptions(questionIndex, (set) => ({
                                              ...set,
                                              correctIndexes: toggleCorrectIndex(
                                                set.correctIndexes,
                                                optionIndex,
                                              ),
                                            }))
                                          : updateQuestion(activeTheme, questionIndex, (current) =>
                                              current.type === "choice"
                                                ? { ...current, correctIndex: optionIndex }
                                                : current,
                                            )
                                      }
                                      aria-label={t("editor.correctOptionN", {
                                        optionIndex: optionIndex + 1,
                                      })}
                                    />
                                    <span className="option-letter" aria-hidden="true">
                                      {OPTION_LETTERS[optionIndex]}
                                    </span>
                                  </label>
                                  <input
                                    className="input"
                                    aria-label={t("editor.optionN", {
                                      optionIndex: optionIndex + 1,
                                    })}
                                    value={option}
                                    data-option={`${activeTheme}:${questionIndex}:${optionIndex}`}
                                    data-testid={`editor-option-${questionIndex}-${optionIndex}`}
                                    placeholder={t("editor.optionN", {
                                      optionIndex: optionIndex + 1,
                                    })}
                                    onKeyDown={(event) => {
                                      if (!event.altKey) return;
                                      const delta =
                                        event.key === "ArrowUp"
                                          ? -1
                                          : event.key === "ArrowDown"
                                            ? 1
                                            : 0;
                                      if (!delta) return;
                                      event.preventDefault();
                                      if (question.type === "multi") {
                                        editMultiOptions(
                                          questionIndex,
                                          (set) => moveOptionMulti(set, optionIndex, delta),
                                          optionIndex + delta,
                                        );
                                      } else {
                                        editOptions(
                                          questionIndex,
                                          (set) => moveOption(set, optionIndex, delta),
                                          optionIndex + delta,
                                        );
                                      }
                                    }}
                                    onChange={(event) =>
                                      updateQuestion(
                                        activeTheme,
                                        questionIndex,
                                        (current) =>
                                          current.type === "choice" || current.type === "multi"
                                            ? {
                                                ...current,
                                                options: replaceOption(
                                                  current.options,
                                                  optionIndex,
                                                  event.target.value,
                                                ),
                                              }
                                            : current,
                                        fieldKey(activeTheme, questionIndex, "option", optionIndex),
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
                                  <div className="option-actions">
                                    <IconButton
                                      name="image"
                                      disabled={imagesBlocked}
                                      label={t("editor.optionImageN", {
                                        optionIndex: optionIndex + 1,
                                      })}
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
                                    <IconButton
                                      name="video"
                                      disabled={videosBlocked}
                                      label={t("editor.optionVideoN", {
                                        optionIndex: optionIndex + 1,
                                      })}
                                      onClick={() => {
                                        setPendingImage(
                                          withCaret({
                                            theme: activeTheme,
                                            question: questionIndex,
                                            field: "option",
                                            option: optionIndex,
                                          }),
                                        );
                                        videoInput.current?.click();
                                      }}
                                    />
                                    <IconButton
                                      name="chevronUp"
                                      label={t("editor.optionUp", {
                                        letter: OPTION_LETTERS[optionIndex] ?? "",
                                      })}
                                      disabled={optionIndex === 0}
                                      onClick={() =>
                                        question.type === "multi"
                                          ? editMultiOptions(
                                              questionIndex,
                                              (set) => moveOptionMulti(set, optionIndex, -1),
                                              optionIndex - 1,
                                            )
                                          : editOptions(
                                              questionIndex,
                                              (set) => moveOption(set, optionIndex, -1),
                                              optionIndex - 1,
                                            )
                                      }
                                    />
                                    <IconButton
                                      name="chevronDown"
                                      label={t("editor.optionDown", {
                                        letter: OPTION_LETTERS[optionIndex] ?? "",
                                      })}
                                      disabled={optionIndex === question.options.length - 1}
                                      onClick={() =>
                                        question.type === "multi"
                                          ? editMultiOptions(
                                              questionIndex,
                                              (set) => moveOptionMulti(set, optionIndex, 1),
                                              optionIndex + 1,
                                            )
                                          : editOptions(
                                              questionIndex,
                                              (set) => moveOption(set, optionIndex, 1),
                                              optionIndex + 1,
                                            )
                                      }
                                    />
                                    <IconButton
                                      name="trash"
                                      label={t("editor.optionRemove", {
                                        letter: OPTION_LETTERS[optionIndex] ?? "",
                                      })}
                                      disabled={question.options.length <= QUIZ_LIMITS.minOptions}
                                      onClick={() =>
                                        removeOption(questionIndex, optionIndex, question)
                                      }
                                    />
                                  </div>
                                </div>
                                {graphemeLength(plainText(option)) > LONG_OPTION_CHARS ? (
                                  <p className="field-hint">{t("editor.optionLong")}</p>
                                ) : null}
                                {hasMediaToken(option) ? (
                                  <div
                                    className="editor-preview"
                                    aria-label={t("editor.optionPreviewN", {
                                      optionIndex: optionIndex + 1,
                                    })}
                                  >
                                    <RichText
                                      text={option}
                                      storage={storage}
                                      quizId={mediaId || previousId}
                                      zoomable
                                    />
                                    <VideoRemove
                                      value={option}
                                      onChange={(value) =>
                                        updateQuestion(activeTheme, questionIndex, (current) =>
                                          current.type === "choice" || current.type === "multi"
                                            ? {
                                                ...current,
                                                options: replaceOption(
                                                  current.options,
                                                  optionIndex,
                                                  value,
                                                ),
                                              }
                                            : current,
                                        )
                                      }
                                    />
                                  </div>
                                ) : null}
                              </div>
                            ))}
                            <div className="option-editor-tools">
                              <Button
                                variant="secondary"
                                icon="plus"
                                disabled={question.options.length >= QUIZ_LIMITS.maxOptions}
                                data-testid={`editor-option-add-${questionIndex}`}
                                onClick={() =>
                                  question.type === "multi"
                                    ? editMultiOptions(
                                        questionIndex,
                                        (set) => addOptionMulti(set, QUIZ_LIMITS.maxOptions),
                                        question.options.length,
                                      )
                                    : editOptions(
                                        questionIndex,
                                        (set) => addOption(set, QUIZ_LIMITS.maxOptions),
                                        question.options.length,
                                      )
                                }
                              >
                                {t("editor.optionAdd")}
                              </Button>
                              <Button
                                variant="secondary"
                                icon="refresh"
                                data-testid={`editor-option-shuffle-${questionIndex}`}
                                onClick={() =>
                                  question.type === "multi"
                                    ? editMultiOptions(questionIndex, (set) => {
                                        const { options, correctIndexes } = shuffleOptionsOnceMulti(
                                          set,
                                          cryptoInt,
                                        );
                                        return { options, correctIndexes };
                                      })
                                    : editOptions(questionIndex, (set) => {
                                        const { options, correctIndex } = shuffleOptionsOnce(
                                          set,
                                          cryptoInt,
                                        );
                                        return { options, correctIndex };
                                      })
                                }
                              >
                                {t("editor.optionsShuffle")}
                              </Button>
                              <Button
                                variant="secondary"
                                data-testid={`editor-option-tf-${questionIndex}`}
                                onClick={() =>
                                  question.options.some((o) => o.trim())
                                    ? setConfirm({
                                        title: t("editor.tfPreset"),
                                        message: t("editor.tfReplace"),
                                        run: () =>
                                          applyTrueFalse(questionIndex, question.type === "multi"),
                                      })
                                    : applyTrueFalse(questionIndex, question.type === "multi")
                                }
                              >
                                {t("editor.tfPreset")}
                              </Button>
                            </div>
                            {question.options.length >= QUIZ_LIMITS.maxOptions ? (
                              <p className="field-hint">{t("editor.optionsMax")}</p>
                            ) : null}
                          </fieldset>
                        )}
                        <label className="field">
                          <span className="field-label">{t("editor.hostNote")}</span>
                          <textarea
                            className="input"
                            rows={2}
                            value={question.notes ?? ""}
                            placeholder={t("editor.hostNoteHint")}
                            onChange={(event) =>
                              updateQuestion(
                                activeTheme,
                                questionIndex,
                                (current) => ({
                                  ...current,
                                  notes: event.target.value,
                                }),
                                `notes:${activeTheme}:${questionIndex}`,
                              )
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
                              questions: [
                                ...item.questions,
                                { type: "text", text: "", answer: "" },
                              ],
                            },
                      ),
                    })
                  }
                >
                  {t("editor.addQuestion")}
                </Button>

                {errors.length > 0 ? (
                  <Card tone="soft" className="error-list">
                    <Eyebrow>{t("editor.errors")}</Eyebrow>
                    <ul>
                      {errors.slice(0, 6).map((error, index) => (
                        <li key={index}>{error}</li>
                      ))}
                    </ul>
                    {errors.length > 6 ? (
                      <p className="hint">{t("editor.moreErrors", { count: errors.length - 6 })}</p>
                    ) : null}
                  </Card>
                ) : null}
              </div>
            </>
          ) : (
            <Card className="editor-empty">
              <p className="muted">{t("editor.noQuiz")}</p>
              <Button variant="primary" icon="plus" onClick={() => newQuiz()}>
                {t("quiz.newTitle")}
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
        ref={videoInput}
        type="file"
        accept=".mp4,.webm,video/mp4,video/webm"
        className="visually-hidden"
        data-testid="question-video-input"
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

      {askToLeave ? (
        <LeaveEditorDialog
          onCancel={() => setAskToLeave(false)}
          onSave={() => void leave("save")}
          onDiscard={() => void leave("discard")}
        />
      ) : null}
      <ConfirmDialog
        open={recovery !== null}
        tone="primary"
        title={t("editor.recoverTitle")}
        message={
          recovery?.orphan
            ? t("editor.recoverDeleted", { title: recovery.held.quiz.title })
            : recovery?.id === ""
              ? t("editor.recoverNew", { title: recovery.held.quiz.title })
              : t("editor.recoverBody")
        }
        confirmLabel={t("editor.recover")}
        cancelLabel={t("editor.discardDraft")}
        initialFocus="confirm"
        onConfirm={() => {
          if (!recovery) return;
          const { id, held, orphan } = recovery;
          if (recovery.nextDraft && !clearJournal()) return;
          setPaused(null);
          if (!id || orphan) {
            detach();
            routeRef.current(null);
          } else if (handle.current && held.revision !== revisionRef.current) {
            // A recovered draft predates the file we opened. Force the engine's conflict-copy
            // path even if the file stays unchanged from now until Save.
            handle.current.openHash = "";
            setNotice({ message: t("library.editorRemote"), tone: "info" });
          }
          lastTarget.current = null;
          setRemoved(null);
          setActiveTheme(0);
          const restored = cloneQuiz(held.quiz);
          if (id && !orphan && draft && id === source.id) {
            history.record({ quiz: draft, theme: activeTheme });
          } else {
            history.start({ quiz: restored, theme: 0 });
          }
          journal.current = { id, quiz: restored };
          saveFailed.current = false;
          setDraft(restored);
          setSource({ id, orphan: Boolean(orphan) });
          setMediaId(held.mediaId);
          setDraftSeq((count) => count + 1);
          revisionRef.current = held.revision;
          setRecovery(null);
          markDirty();
        }}
        onCancel={() => {
          try {
            if (recovery) draftStore.clear(recovery.id, recovery.held.quiz);
          } catch {
            setDraftStatus("error");
            return;
          }
          if (recovery && !recovery.id) discardDraftMedia(recovery.held.mediaId);
          setPaused(null);
          setRecovery(null);
          if (recovery?.nextDraft) runNewQuiz(recovery.nextDraft);
        }}
        onDismiss={() => {
          if (recovery?.id && recovery.id === previousId) setPaused(recovery);
          setRecovery(null);
        }}
      />
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        message={confirm?.message ?? ""}
        confirmLabel={t("ui.confirm")}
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
