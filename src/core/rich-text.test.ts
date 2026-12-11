import { describe, expect, test } from "bun:test";
import { imageRefs, parseRichText, plainText, refsFromQuiz } from "./rich-text";

describe("rich text", () => {
  test("parses inline images and keeps literal text", () => {
    const runs = parseRichText("До [[img:abc.webp|s]] после");
    expect(runs).toEqual([
      { kind: "text", text: "До " },
      { kind: "image", file: "abc.webp", size: "s" },
      { kind: "text", text: " после" },
    ]);
  });

  test("defaults to medium size and merges adjacent text", () => {
    const runs = parseRichText("a[[img:pic.png]]b[[img:two.jpg|l]]c");
    expect(runs.filter((run) => run.kind === "image").map((run) => run.size)).toEqual(["m", "l"]);
    expect(plainText("a[[img:pic.png]]b")).toBe("ab");
  });

  test("malformed or unsafe tokens stay literal text", () => {
    expect(parseRichText("[[img:../evil.webp]]")).toEqual([
      { kind: "text", text: "[[img:../evil.webp]]" },
    ]);
    expect(parseRichText("[[img:no-extension]]")).toEqual([
      { kind: "text", text: "[[img:no-extension]]" },
    ]);
    expect(plainText("[[img:x.webp]] hello")).toBe("hello");
  });

  test("image refs are unique and ordered", () => {
    expect(imageRefs("[[img:a.webp]] [[img:b.png]] [[img:a.webp]]")).toEqual(["a.webp", "b.png"]);
    expect(
      refsFromQuiz({
        themes: [
          {
            questions: [
              { type: "text", text: "[[img:a.webp]]", answer: "[[img:b.png]]" },
              { type: "choice", text: "q", options: ["[[img:c.jpg]]"], correct: 0 },
            ],
          },
        ],
      }),
    ).toEqual(["a.webp", "b.png", "c.jpg"]);
  });

  test("presenter-notes images count: the library and the rooms share this scan", () => {
    const refs = refsFromQuiz({
      themes: [{ questions: [{ type: "text", text: "q", answer: "a", notes: "[[img:n.webp]]" }] }],
    });
    expect(refs).toEqual(["n.webp"]);
  });

  test("an unsupported (schema 3) question still pins its images", () => {
    const raw = { type: "future", text: "[[img:u.webp]]", options: ["[[img:v.png]]"] };
    expect(refsFromQuiz({ themes: [{ questions: [{ type: "unsupported", raw }] }] })).toEqual([
      "u.webp",
      "v.png",
    ]);
  });
});
