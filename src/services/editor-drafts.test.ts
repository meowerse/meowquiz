import { expect, test } from "bun:test";
import { createBlankQuiz } from "../core/quiz";
import { clearEditorDrafts, editorDrafts } from "./editor-drafts";

const data = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => {
    data.set(key, value);
  },
  removeItem: (key: string) => {
    data.delete(key);
  },
  get length() {
    return data.size;
  },
  key: (index: number) => [...data.keys()][index] ?? null,
};

test("draft survives a new store instance, keeps its revision and is isolated by scope and uid", () => {
  const drafts = editorDrafts("alice");
  const quiz = createBlankQuiz("Draft");
  drafts.put("uid", { quiz, revision: "base-v1", savedAt: 10, mediaId: "uid" });
  expect(editorDrafts("alice").read("uid")?.quiz).toEqual(quiz);
  expect(editorDrafts("alice").read("uid")?.revision).toBe("base-v1");
  expect(editorDrafts("bob").read("uid")).toBeNull();
  expect(drafts.read("other")).toBeNull();
});

test("finishing an earlier save cannot clear subsequent typing; discard clears the exact draft", () => {
  const drafts = editorDrafts("test");
  const earlier = createBlankQuiz("Earlier");
  const newer = { ...earlier, title: "New typing" };
  drafts.put("uid", { quiz: newer, revision: "base", savedAt: 20, mediaId: "uid" });
  drafts.clear("uid", earlier);
  expect(drafts.read("uid")?.quiz.title).toBe("New typing");
  drafts.clear("uid", newer);
  expect(drafts.read("uid")).toBeNull();
});

test("remove drops a superseded slot after its latest content moved elsewhere", () => {
  const drafts = editorDrafts("test");
  const latest = { ...createBlankQuiz("Flushed"), title: "Flushed typing" };
  drafts.put("old-id", { quiz: latest, revision: "base", savedAt: 20, mediaId: "old-id" });
  drafts.put("new-id", { quiz: latest, revision: "base", savedAt: 20, mediaId: "new-id" });
  drafts.remove("old-id");
  expect(drafts.read("old-id")).toBeNull();
  expect(drafts.read("new-id")?.quiz.title).toBe("Flushed typing");
});

test("legacy blank drafts and a local quiz named new use independent slots", () => {
  const drafts = editorDrafts("local");
  const older = { quiz: createBlankQuiz("Blank"), revision: "", mediaId: "draft-old", savedAt: 1 };
  localStorage.setItem("meowquiz:editor-draft:local:new", JSON.stringify(older));
  expect(drafts.read("new")).toBeNull();
  drafts.put("new", { ...older, mediaId: "new", quiz: createBlankQuiz("new") });
  expect(drafts.read("")?.mediaId).toBe("draft-old");
  expect(drafts.read("new")?.mediaId).toBe("new");
  drafts.clear("", older.quiz);
  expect(drafts.ids()).toEqual(["new"]);
});

test("signing an account out of this device clears only that account's drafts", () => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
  const quiz = createBlankQuiz("Draft");
  editorDrafts("alice").put("uid", { quiz, revision: "r", savedAt: 1, mediaId: "uid" });
  editorDrafts("alice").put("", { quiz, revision: "r", savedAt: 2, mediaId: "" });
  editorDrafts("bob").put("uid", { quiz, revision: "r", savedAt: 3, mediaId: "uid" });
  clearEditorDrafts("alice");
  expect(editorDrafts("alice").read("uid")).toBeNull();
  expect(editorDrafts("alice").read("")).toBeNull();
  expect(editorDrafts("bob").read("uid")?.savedAt).toBe(3);
});
