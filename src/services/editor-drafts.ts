import type { Quiz } from "../contracts/quiz";
import { cloneQuiz } from "../core/quiz";

export interface EditorDraft {
  revision: string;
  savedAt: number;
  quiz: Quiz;
  mediaId: string;
}

/** Local only, scoped to the account and quiz uid/ref; never sent to library sync or backups. */
const draftPrefix = (scope: string): string =>
  `meowquiz:editor-draft:${encodeURIComponent(scope)}:`;

function draftKeys(prefix: string): string[] {
  const keys: string[] = [];
  if (typeof localStorage === "undefined") return keys;
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

/** Signing an account out of the device removes its unsaved drafts with the rest of its cache. */
export function clearEditorDrafts(scope: string): void {
  try {
    for (const key of draftKeys(draftPrefix(scope))) localStorage.removeItem(key);
  } catch {
    // storage blocked: nothing was stored either
  }
}

export function editorDrafts(scope: string) {
  const prefix = draftPrefix(scope);
  // Empty suffix is reserved for an untitled draft. Older builds used "new", also a valid quiz ID.
  const key = (id: string): string => `${prefix}${encodeURIComponent(id)}`;
  function migrateBlank(): void {
    if (typeof localStorage === "undefined") return;
    const old = localStorage.getItem(key("new"));
    if (!old) return;
    let mediaId: unknown;
    try {
      mediaId = JSON.parse(old)?.mediaId;
    } catch {
      return;
    }
    if (typeof mediaId !== "string" || mediaId === "new") return;
    if (localStorage.getItem(key("")) === null) localStorage.setItem(key(""), old);
    if (localStorage.getItem(key("")) === old) localStorage.removeItem(key("new"));
  }
  return {
    ids(): string[] {
      migrateBlank();
      return draftKeys(prefix).map((name) => decodeURIComponent(name.slice(prefix.length)));
    },
    read(id: string): EditorDraft | null {
      if (typeof localStorage === "undefined") return null;
      if (!id || id === "new") migrateBlank();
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
      if (!id || id === "new") migrateBlank();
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
