import { expect, test } from "bun:test";
import { createBlankQuiz } from "../core/quiz";
import { editorDrafts } from "./editor-drafts";

const data = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => {
    data.set(key, value);
  },
  removeItem: (key: string) => {
    data.delete(key);
  },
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
