import { describe, expect, test } from "bun:test";
import {
  hasMeaningfulContent,
  imageRefs,
  parseRichText,
  plainText,
  refsFromQuiz,
  videoRefs,
} from "./rich-text";
import { MAX_VIDEO_BYTES, sniffVideo, validVideo } from "./video";

const clip = `${"a".repeat(24)}.webm`;
const token = `[[video:${clip}]]`;
const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0]);
const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

describe("video tokens", () => {
  test("parse beside text and images, and never show in plain text", () => {
    const image = `${"b".repeat(24)}.png`;
    const input = `Look ${token} [[img:${image}|s]] here`;
    expect(parseRichText(input).map((run) => run.kind)).toEqual([
      "text",
      "video",
      "text",
      "image",
      "text",
    ]);
    expect(plainText(input)).not.toContain("[[");
    expect(videoRefs(input)).toEqual([clip]);
    expect(imageRefs(input)).toEqual([image]);
    expect(hasMeaningfulContent(token)).toBe(true);
  });

  test("only a content-hash name with an accepted extension is a video", () => {
    for (const bad of ["[[video:x.webm]]", `[[video:${"a".repeat(24)}.mov]]`]) {
      expect(videoRefs(bad)).toEqual([]);
    }
  });

  test("the quiz-wide scan keeps videos, so prune and bundles never drop them", () => {
    const quiz = { themes: [{ questions: [{ text: "q", options: ["1", token] }] }] };
    expect(refsFromQuiz(quiz)).toEqual([clip]);
  });
});

describe("video containers", () => {
  test("are recognised by their bytes", () => {
    expect(sniffVideo(webm)).toBe("webm");
    expect(sniffVideo(mp4)).toBe("mp4");
    expect(sniffVideo(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull();
  });

  test("a stored video must agree on name, size and container", () => {
    expect(validVideo(clip, webm)).toBe(true);
    expect(validVideo(clip, mp4)).toBe(false);
    expect(validVideo("clip.webm", webm)).toBe(false);
    const huge = new Uint8Array(MAX_VIDEO_BYTES + 1);
    huge.set(webm);
    expect(validVideo(clip, huge)).toBe(false);
  });
});
