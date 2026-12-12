import type { Quiz } from "../contracts/quiz";
import { cloneQuiz } from "../core/quiz";

export interface EditorDraft {
  revision: string;
  savedAt: number;
  quiz: Quiz;
  mediaId: string;
}

/** Local only, scoped to the account and quiz uid/ref; never sent to library sync or backups. */
export function editorDrafts(scope: string) {
  const key = (id: string): string =>
    `meowquiz:editor-draft:${encodeURIComponent(scope)}:${encodeURIComponent(id || "new")}`;
  return {
    read(id: string): EditorDraft | null {
      const text = localStorage.getItem(key(id));
      if (!text) return null;
      try {
        const raw = JSON.parse(text) as EditorDraft;
        if (
          typeof raw.revision !== "string" ||
          !Number.isFinite(raw.savedAt) ||
          typeof raw.mediaId !== "string" ||
          !Array.isArray(raw.quiz?.themes)
        )
          return null;
        return { ...raw, quiz: cloneQuiz(raw.quiz) };
      } catch {
        return null;
      }
    },
    put(id: string, draft: EditorDraft): void {
      localStorage.setItem(key(id), JSON.stringify(draft));
    },
    /** A save may only clear the exact content it captured, never subsequent typing. */
    clear(id: string, quiz: Quiz): void {
      const held = this.read(id);
      if (held && JSON.stringify(held.quiz) === JSON.stringify(quiz))
        localStorage.removeItem(key(id));
    },
  };
}
