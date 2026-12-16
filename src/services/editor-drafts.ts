import type { Quiz } from "../contracts/quiz";
import { cloneQuiz, serializeQuizText } from "../core/quiz";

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

/**
 * Re-keys local editor drafts when a legacy quiz id migrates to an immutable id. The draft key is
 * `<scope>:<encoded id>`; its `mediaId` and runtime `quiz.id` follow the same alias.
 */
export function migrateEditorDraftIds(aliases: Record<string, string>): void {
  if (typeof localStorage === "undefined" || Object.keys(aliases).length === 0) return;
  const marker = "meowquiz:editor-draft:";
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(marker)) keys.push(key);
    }
    for (const key of keys) {
      const rest = key.slice(marker.length);
      const separator = rest.lastIndexOf(":");
      if (separator < 0) continue;
      const scopePart = rest.slice(0, separator);
      let id: string;
      try {
        id = decodeURIComponent(rest.slice(separator + 1));
      } catch {
        continue;
      }
      const nextId = aliases[id];
      if (!nextId || nextId === id) continue;
      const targetKey = `${marker}${scopePart}:${encodeURIComponent(nextId)}`;
      const text = localStorage.getItem(key);
      if (text === null) continue;
      let nextText = text;
      try {
        const raw = JSON.parse(text) as EditorDraft;
        const oldMedia = raw.mediaId;
        const nextMedia = aliases[oldMedia] ?? oldMedia;
        const nextQuiz = raw.quiz && raw.quiz.id === id ? { ...raw.quiz, id: nextId } : raw.quiz;
        if (nextMedia !== oldMedia || nextQuiz !== raw.quiz) {
          nextText = JSON.stringify({ ...raw, quiz: nextQuiz, mediaId: nextMedia });
        }
      } catch {
        // Keep opaque text; still move the key.
      }
      const existing = localStorage.getItem(targetKey);
      if (existing === null) {
        localStorage.setItem(targetKey, nextText);
        localStorage.removeItem(key);
      } else {
        try {
          const before = JSON.parse(existing) as { savedAt?: number };
          const incoming = JSON.parse(nextText) as { savedAt?: number };
          if ((incoming.savedAt ?? 0) > (before.savedAt ?? 0)) {
            localStorage.setItem(targetKey, nextText);
            localStorage.removeItem(key);
          }
        } catch {
          // Leave both untouched when neither draft can be compared.
        }
      }
    }
  } catch {
    // Storage blocked: nothing to migrate.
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
      if (held && serializeQuizText(held.quiz) === serializeQuizText(quiz))
        localStorage.removeItem(key(id));
    },
    /** Drop a superseded slot once its latest content was copied to another id. */
    remove(id: string): void {
      if (!id || id === "new") migrateBlank();
      localStorage.removeItem(key(id));
    },
  };
}
