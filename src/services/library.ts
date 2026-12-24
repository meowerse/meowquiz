import { blockedMessage, blockedOnline } from "./text-only";
import type { Quiz } from "../contracts/quiz";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { isCloudQuizId, isQuizId, makeId, newQuizId } from "../core/ids";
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
import { hasVideo, refsFromQuiz } from "../core/rich-text";
import { readSavedSession, redirectSavedSessionQuiz } from "./persistence";
import { clearMediaCache } from "./media";
import { migrateEditorDraftIds } from "./editor-drafts";
import { mintUniqueQuizId, recordQuizAliases, resolveQuizAliasTarget } from "./quiz-aliases";
import { t } from "../i18n";

export interface QuizSummary {
  id: string;
  title: string;
  summary: string;
  playable: boolean;
  blockedOnline: boolean;
  hasVideo: boolean;
  /** Made with a newer MeowQuiz: listed, never edited, played or pushed. */
  readOnly: boolean;
  errors: string[];
}

function quizPath(id: string): string {
  return `${DATA_LAYOUT.quizzes}/${makeId(id)}.json`;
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
    const session = await readSavedSession(storage);
    return session ? { quizId: session.quiz.id, refs: new Set(refsFromQuiz(session.quiz)) } : null;
  } catch {
    return null;
  }
}

export interface LibraryOptions {
  /** Cloud space / legacy callers accept existing `q_` uid ids as stable; local ids are always immutable. */
  stableIds?: boolean;
  /** Restrict user writes only. Existing cloud files can still be read and backed up. */
  cloudWrite?: boolean;
  /** The account journal can still own images after a remote edit or deletion. */
  heldDraft?: (id: string) => Promise<Quiz | null>;
  /** Id for a save with no previous id (defaults to a fresh immutable local id). */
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
              hasVideo: hasVideo(quiz),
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

  /** Reads the direct file or its legacy alias target once; returns the resolved id and text. */
  private async readResolved(requested: string): Promise<{ id: string; text: string } | null> {
    const id = makeId(requested);
    if (!id) return null;
    const direct = await this.storage.readText(quizPath(id));
    if (direct !== null) return { id, text: direct };
    const target = await resolveQuizAliasTarget(this.storage, id);
    const targetId = target ? makeId(target) : "";
    if (!targetId) return null;
    const text = await this.storage.readText(quizPath(targetId));
    return text === null ? null : { id: targetId, text };
  }

  /** Direct lookup plus legacy alias (old slug/session/draft key -> immutable id). */
  private async resolveStoredId(requested: string): Promise<string> {
    const id = makeId(requested);
    if (!id) return id;
    return (await this.readResolved(id))?.id ?? id;
  }

  private acceptsStableId(id: string): boolean {
    if (this.options.stableIds) return true;
    return isQuizId(id) || isCloudQuizId(id);
  }

  private async mintId(): Promise<string> {
    const mint = this.options.mintId ?? newQuizId;
    if (this.options.stableIds) {
      // The cloud space mints protocol uids; media may already be staged under that uid.
      const id = makeId(mint());
      if (!id) throw new Error(t("err.nameExhausted"));
      return id;
    }
    return mintUniqueQuizId(this.storage, mint);
  }

  async loadLossless(id: string): Promise<Quiz | null> {
    if (!id || makeId(id) !== id) return null;
    const found = await this.readResolved(id);
    if (!found) return null;
    try {
      const raw: unknown = JSON.parse(found.text);
      return losslessQuiz(raw) ? parseQuiz(raw, found.id) : null;
    } catch {
      return null;
    }
  }

  async load(id: string): Promise<Quiz | null> {
    const found = await this.readResolved(id);
    if (!found) return null;
    try {
      return parseQuiz(JSON.parse(found.text), found.id);
    } catch {
      return null;
    }
  }

  async exists(id: string): Promise<boolean> {
    return (await this.readResolved(id)) !== null;
  }

  /** Check before staging attachments as well as at the final write boundary. */
  assertWritable(quiz: Quiz): void {
    if (this.options.cloudWrite && blockedOnline(quiz)) throw new Error(blockedMessage(quiz));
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
   * Saves under the quiz's immutable id. A new quiz or imported copy gets a fresh random id;
   * renaming/editing never changes it. A legacy title-derived previous id migrates to a fresh
   * random id and records the old id as an alias. `draftMediaId` is the media folder owned by a
   * brand-new draft so imported images follow the final id.
   */
  async save(quiz: Quiz, previousId = "", draftMediaId = ""): Promise<{ quiz: Quiz; id: string }> {
    this.assertWritable(quiz);
    const baseTitle = quiz.title.trim();
    if (!baseTitle) throw new Error(t("err.titleRequired"));
    const previous = previousId ? await this.resolveStoredId(previousId) : "";
    const migratingLegacy = previous !== "" && !this.acceptsStableId(previous);
    let id: string;
    if (previous !== "" && !migratingLegacy) id = previous;
    else if (migratingLegacy) {
      const existing = await resolveQuizAliasTarget(this.storage, previous);
      // Reuse the alias target of an interrupted alias-first migration; never leave a second copy.
      id =
        existing && isQuizId(existing) && (await this.storage.readText(quizPath(existing))) === null
          ? existing
          : await this.mintId();
    } else id = await this.mintId();

    const saved: Quiz = { ...cloneQuiz(quiz), id, title: baseTitle };

    // Record the legacy alias before writing the new file: a crash retries under the same id
    // instead of leaving an orphan quiz file.
    if (previous && previous !== id) await recordQuizAliases(this.storage, { [previous]: id });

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

    // Old slug/hash ids (and later bookmarks/draft keys) keep resolving to the new immutable id.
    if (previous && previous !== id) migrateEditorDraftIds({ [previous]: id });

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
    if (previous && previous !== id) {
      // Before the old media folder goes away, so a crash never strands the session.
      await redirectSavedSessionQuiz(this.storage, previous, id).catch(() => undefined);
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
    const mediaId = await this.resolveStoredId(id);
    await this.storage.remove(quizPath(mediaId));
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
    const sourceId = await this.resolveStoredId(id);
    await copyTree(
      this.storage,
      `${DATA_LAYOUT.media}/${sourceId}`,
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
