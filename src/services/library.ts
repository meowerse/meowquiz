import { blockedOnline } from "./text-only";
import type { Quiz } from "../contracts/quiz";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { makeId, MAX_ID_LENGTH } from "../core/ids";
import {
  cloneQuiz,
  losslessQuiz,
  createDemoQuiz,
  isPlayable,
  isReadOnly,
  parseQuiz,
  serializeQuizText,
  summaryText,
  validateQuiz,
} from "../core/quiz";
import { refsFromQuiz } from "../core/rich-text";
import { GameSession } from "../core/session";
import { writeIfNewer, stampOf } from "./persistence";
import { clearMediaCache } from "./media";
import { t } from "../i18n";

export interface QuizSummary {
  id: string;
  title: string;
  summary: string;
  playable: boolean;
  blockedOnline: boolean;
  /** Made with a newer MeowQuiz: listed, never edited, played or pushed. */
  readOnly: boolean;
  errors: string[];
}

function quizPath(id: string): string {
  return `${DATA_LAYOUT.quizzes}/${makeId(id)}.json`;
}

/** A missing source is fine for case-only renames; the target may be the same file. */
async function ignoreMissing(task: Promise<void>): Promise<void> {
  try {
    await task;
  } catch {
    return;
  }
}

async function copyTree(storage: StorageAdapter, from: string, to: string): Promise<void> {
  for (const name of await storage.list(from)) {
    const bytes = await storage.readBytes(`${from}/${name}`);
    if (bytes) {
      await storage.writeBytesAtomic(`${to}/${name}`, bytes);
    } else {
      await copyTree(storage, `${from}/${name}`, `${to}/${name}`);
    }
  }
}

interface HeldSession {
  quizId: string;
  refs: Set<string>;
}

/**
 * The resumable session keeps its own quiz copy but loads images by quiz id, so
 * its media must outlive pruning, renames and deletes of the library quiz.
 */
async function readHeldSession(storage: StorageAdapter): Promise<HeldSession | null> {
  try {
    const text = await storage.readText(DATA_LAYOUT.session);
    const session = text === null ? null : GameSession.fromState(JSON.parse(text));
    return session ? { quizId: session.quiz.id, refs: new Set(refsFromQuiz(session.quiz)) } : null;
  } catch {
    return null;
  }
}

/** Points a saved session at the renamed media folder; unparsable sessions are left untouched. */
async function redirectSession(storage: StorageAdapter, from: string, to: string): Promise<void> {
  const text = await storage.readText(DATA_LAYOUT.session);
  if (text === null) return;
  const state = JSON.parse(text) as { quizId?: unknown };
  if (state.quizId !== from) return;
  state.quizId = to;
  // Only redirect the exact snapshot read above: a concurrent delete/new game wins.
  const stamp = Math.max(Date.now(), stampOf(text) + 1);
  await writeIfNewer(
    storage,
    DATA_LAYOUT.session,
    JSON.stringify({ ...state, savedAt: stamp }),
    stamp,
    (current) => (current === text ? 0 : Infinity),
  );
}

export interface LibraryOptions {
  /** Cloud space: the file name is a stable uid, so a save never derives or changes the id from the title. */
  stableIds?: boolean;
  /** Restrict user writes only. Existing cloud files can still be read and backed up. */
  cloudWrite?: boolean;
  /** The account journal can still own images after a remote edit or deletion. */
  heldDraft?: (id: string) => Promise<Quiz | null>;
  /** Id for a save with no previous id (stable mode only). */
  mintId?: () => string;
  /** Fires after a successful `save` or `remove`; the cloud sync only uses it to schedule a push. */
  onChange?: (id: string) => void;
}

export class QuizLibrary {
  private demo: Promise<QuizSummary[]> | null = null;
  private readonly storage: StorageAdapter;
  private readonly options: LibraryOptions;

  constructor(storage: StorageAdapter, options: LibraryOptions = {}) {
    this.storage = storage;
    this.options = options;
  }

  async list(): Promise<QuizSummary[]> {
    const names = await this.storage.list(DATA_LAYOUT.quizzes);
    const entries = await Promise.all(
      names
        .filter((name) => name.toLowerCase().endsWith(".json"))
        .map(async (name) => {
          const id = name.slice(0, -5);
          const text = await this.storage.readText(`${DATA_LAYOUT.quizzes}/${name}`);
          if (text === null) return null;
          try {
            const quiz = parseQuiz(JSON.parse(text), id);
            const errors = validateQuiz(quiz);
            return {
              id,
              title: quiz.title,
              summary: summaryText(quiz),
              playable: isPlayable(quiz),
              blockedOnline: blockedOnline(quiz),
              readOnly: isReadOnly(quiz),
              errors,
            } satisfies QuizSummary;
          } catch {
            // Corrupt files are left on disk and skipped, never rewritten.
            return null;
          }
        }),
    );
    return entries
      .filter((entry): entry is QuizSummary => entry !== null)
      .toSorted((a, b) => a.title.localeCompare(b.title, "ru"));
  }

  async loadLossless(id: string): Promise<Quiz | null> {
    if (makeId(id) !== id) return null;
    const text = await this.storage.readText(quizPath(id));
    if (text === null) return null;
    try {
      const raw: unknown = JSON.parse(text);
      return losslessQuiz(raw) ? parseQuiz(raw, id) : null;
    } catch {
      return null;
    }
  }

  async load(id: string): Promise<Quiz | null> {
    const text = await this.storage.readText(quizPath(id));
    if (text === null) return null;
    try {
      return parseQuiz(JSON.parse(text), makeId(id));
    } catch {
      return null;
    }
  }

  async exists(id: string): Promise<boolean> {
    return (await this.storage.readText(quizPath(id))) !== null;
  }

  /** Check before staging attachments as well as at the final write boundary. */
  assertWritable(quiz: Quiz): void {
    if (this.options.cloudWrite && blockedOnline(quiz)) throw new Error(t("online.textOnly"));
  }

  private async prune(id: string, keep: Set<string>): Promise<void> {
    const draft = await this.options.heldDraft?.(id);
    if (draft) {
      for (const name of refsFromQuiz(draft)) keep.add(name);
    }
    const dir = `${DATA_LAYOUT.media}/${id}`;
    for (const name of await this.storage.list(dir)) {
      if (!keep.has(name)) await this.storage.remove(`${dir}/${name}`);
    }
  }

  /**
   * Saves a quiz under an id derived from its title, resolving collisions.
   * `draftMediaId` is the media folder owned by a brand-new draft; the editor
   * passes it so imported images follow the final id without ever deleting
   * media that belongs to an existing quiz with the same title.
   */
  async save(quiz: Quiz, previousId = "", draftMediaId = ""): Promise<{ quiz: Quiz; id: string }> {
    this.assertWritable(quiz);
    const baseTitle = quiz.title.trim();
    if (!baseTitle) throw new Error(t("err.titleRequired"));
    const previous = previousId ? makeId(previousId) : "";
    let title = baseTitle;
    let id = makeId(title);
    if (this.options.stableIds) {
      const minted = previous || (this.options.mintId ? makeId(this.options.mintId()) : "");
      if (!minted) throw new Error(t("err.nameExhausted"));
      id = minted;
    }
    let suffix = 2;
    while (
      !this.options.stableIds &&
      id !== previous &&
      (id.toLowerCase() === previous.toLowerCase()
        ? (await this.storage.list(DATA_LAYOUT.quizzes)).includes(`${id}.json`) ||
          (await this.storage.list(DATA_LAYOUT.media)).includes(id)
        : (await this.exists(id)) ||
          (await this.storage.list(`${DATA_LAYOUT.media}/${id}`)).length > 0)
    ) {
      // A plain `title (n)` can truncate back to the same 80-char id forever;
      // reserve room for the suffix so every attempt is a new filename.
      const tail = ` (${suffix})`;
      const stem =
        baseTitle.length > MAX_ID_LENGTH - tail.length
          ? baseTitle.slice(0, MAX_ID_LENGTH - tail.length).trimEnd()
          : baseTitle;
      title = `${stem}${tail}`;
      id = makeId(title);
      suffix += 1;
      if (suffix > 10_000) throw new Error(t("err.nameExhausted"));
    }

    const saved: Quiz = { ...cloneQuiz(quiz), id, title };

    // Case-only renames must happen before the write: on a case-insensitive
    // filesystem the old and new paths are the same file, and removing the
    // "old" name afterwards would delete the freshly written data.
    const caseOnly =
      previous !== "" && previous !== id && previous.toLowerCase() === id.toLowerCase();
    if (caseOnly) {
      await ignoreMissing(this.storage.rename(quizPath(previous), quizPath(id)));
      const mediaNames = await this.storage.list(`${DATA_LAYOUT.media}/${previous}`);
      if (mediaNames.length > 0) {
        await ignoreMissing(
          this.storage.rename(`${DATA_LAYOUT.media}/${previous}`, `${DATA_LAYOUT.media}/${id}`),
        );
      }
    }

    if (caseOnly) {
      await this.storage.writeTextAtomic(quizPath(id), serializeQuizText(saved));
      await redirectSession(this.storage, previous, id).catch(() => undefined);
      clearMediaCache(this.storage);
      this.options.onChange?.(id);
      return { quiz: saved, id };
    }

    // Stage media first so a failed copy never leaves a quiz JSON pointing at
    // missing images; the old quiz stays intact until the new JSON is written.
    const sourceMedia = previous || draftMediaId;
    const copyMedia = sourceMedia !== "" && sourceMedia !== id;
    if (copyMedia) {
      try {
        await copyTree(
          this.storage,
          `${DATA_LAYOUT.media}/${sourceMedia}`,
          `${DATA_LAYOUT.media}/${id}`,
        );
      } catch (error) {
        await this.storage.remove(`${DATA_LAYOUT.media}/${id}`);
        throw error;
      }
    }

    try {
      await this.storage.writeTextAtomic(quizPath(id), serializeQuizText(saved));
    } catch (error) {
      if (copyMedia) await this.storage.remove(`${DATA_LAYOUT.media}/${id}`);
      throw error;
    }

    const held = await readHeldSession(this.storage);
    try {
      const keep = new Set(refsFromQuiz(saved));
      // Media a saved game still needs survives, even if the edited quiz dropped it.
      if (held && (held.quizId === previous || held.quizId === id)) {
        for (const name of held.refs) keep.add(name);
      }
      await this.prune(id, keep);
    } catch {
      // Pruning is best-effort; a failed orphan removal must not fail the save.
    }
    if (held && previous && previous !== id && held.quizId === previous) {
      // Before the old media folder goes away, so a crash never strands the session.
      await redirectSession(this.storage, previous, id);
    }
    // A recovered orphan may share its original UID with a resumable game.
    if (
      copyMedia &&
      (previous || held?.quizId !== sourceMedia) &&
      !(this.options.stableIds && !previous && !sourceMedia.startsWith("draft-"))
    ) {
      // Only delete a folder this save owns (the previous quiz, or an explicit
      // draft media id). Never delete another quiz's media.
      await this.storage.remove(`${DATA_LAYOUT.media}/${sourceMedia}`);
    }
    if (previous && previous !== id) {
      await this.storage.remove(quizPath(previous));
    }
    clearMediaCache(this.storage);
    this.options.onChange?.(id);
    return { quiz: saved, id };
  }

  async remove(id: string): Promise<void> {
    const mediaId = makeId(id);
    await this.storage.remove(quizPath(id));
    // A saved game of this quiz stays playable: keep only the images it uses.
    const held = await readHeldSession(this.storage);
    if (held?.quizId === mediaId || this.options.heldDraft) {
      await this.prune(mediaId, held?.quizId === mediaId ? held.refs : new Set());
    } else {
      await this.storage.remove(`${DATA_LAYOUT.media}/${mediaId}`);
    }
    clearMediaCache(this.storage);
    this.options.onChange?.(mediaId);
  }

  async duplicate(id: string): Promise<string> {
    const quiz = await this.load(id);
    if (!quiz) throw new Error(t("err.quizNotFound"));
    const copy: Quiz = {
      ...cloneQuiz(quiz),
      id: "",
      title: t("quiz.copyTitle", { title: quiz.title }),
    };
    const saved = await this.save(copy);
    await copyTree(
      this.storage,
      `${DATA_LAYOUT.media}/${makeId(id)}`,
      `${DATA_LAYOUT.media}/${saved.id}`,
    );
    return saved.id;
  }

  /**
   * First launch ships one playable set so the app is usable immediately.
   * Returns the library listing so startup does not read every quiz twice; the
   * result is the listing at first call, not kept up to date.
   */
  async ensureDemo(): Promise<QuizSummary[]> {
    this.demo ??= (async () => {
      const existing = await this.list();
      if (existing.length > 0) return existing;
      await this.save(createDemoQuiz());
      return this.list();
    })();
    return this.demo;
  }
}
