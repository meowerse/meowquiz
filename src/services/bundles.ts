import { strFromU8, strToU8, unzipSync, type Zippable } from "fflate";
import { unzipOff, zipOff, ZipWorkerError } from "./zip";
import type { Quiz } from "../contracts/quiz";
import { makeId, newSessionId, safeId } from "../core/ids";
import { parseQuiz, serializeQuizText, validateStructure } from "../core/quiz";
import { headerSizeAllowed } from "../core/image-size";
import { hasVideo, refsFromQuiz } from "../core/rich-text";
import { MAX_VIDEO_BYTES, validVideo, VIDEO_NAME } from "../core/video";
import type { StorageAdapter } from "../contracts/storage";
import type { QuizLibrary } from "./library";
import { t } from "../i18n";

/** Thrown by our own size guards inside the unzip filter; passed through, not re-wrapped. */
class LimitError extends Error {}

const MAX_JSON = 4 * 1024 * 1024;
const MAX_MEDIA = 16 * 1024 * 1024;
export const MAX_ARCHIVE = 512 * 1024 * 1024;
const MAX_ENTRIES = 400;
const MEDIA_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg)$/i;

interface Manifest {
  app_version: string;
  exported_at: string;
  format: "justgame.quiz";
  format_version: 1;
  id: string;
  media: string[];
  schema: number;
  title: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function magic(file: string, bytes: Uint8Array): boolean {
  const ascii = (start: number, end: number): string =>
    String.fromCharCode(...bytes.slice(start, end));
  if (file.toLowerCase().endsWith(".png")) {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (/\.(jpe?g)$/i.test(file)) {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
}

function parseManifest(bytes: Uint8Array): Manifest {
  if (bytes.byteLength > MAX_JSON) throw new Error(t("err.manifestTooBig"));
  let raw: unknown;
  try {
    raw = JSON.parse(strFromU8(bytes));
  } catch {
    throw new Error(t("err.manifestCorrupt"));
  }
  if (!isRecord(raw)) throw new Error(t("err.manifestCorrupt"));
  if (
    raw.format !== "justgame.quiz" ||
    raw.format_version !== 1 ||
    !Number.isInteger(raw.schema) ||
    (raw.schema as number) < 2
  ) {
    throw new Error(t("err.bundleIncompatible"));
  }
  if (typeof raw.title !== "string" || typeof raw.id !== "string") {
    throw new Error(t("err.manifestNoTitle"));
  }
  if (!Array.isArray(raw.media) || !raw.media.every((file) => typeof file === "string")) {
    throw new Error(t("err.manifestImagesCorrupt"));
  }
  return raw as unknown as Manifest;
}

/** The Godot build reads only schema 2 and plays text and exactly-4-option questions; it loads anything else as invalid. */
export function godotCannotPlay(quiz: Quiz): boolean {
  if (quiz.schema > 2 || hasVideo(quiz)) return true;
  return quiz.themes.some((theme) =>
    theme.questions.some(
      (q) =>
        q.type === "multi" ||
        q.type === "unsupported" ||
        (q.type === "choice" && q.options.length !== 4),
    ),
  );
}

/** Builds a Godot-compatible `.justquiz` ZIP with manifest, quiz and media. */
export async function exportQuizBundle(
  storage: StorageAdapter,
  quiz: Quiz,
  mediaId = quiz.id,
): Promise<{ bytes: Uint8Array; filename: string }> {
  const refs = refsFromQuiz(quiz);
  const entries: Zippable = {
    "manifest.json": [
      strToU8(
        JSON.stringify({
          app_version: "1.0.0",
          exported_at: new Date().toISOString(),
          format: "justgame.quiz",
          format_version: 1,
          id: quiz.id || quiz.title,
          media: refs,
          schema: quiz.schema,
          title: quiz.title,
        } satisfies Manifest),
      ),
      { level: 6 },
    ],
    "quiz.json": [strToU8(serializeQuizText(quiz)), { level: 6 }],
  };
  // Media is already compressed; storing it is much faster than
  // deflating compressed bytes and barely changes the archive size.
  const media = await Promise.all(
    refs.map(async (file) => {
      const bytes = await storage.readBytes(`media/${makeId(mediaId)}/${file}`);
      if (!bytes) throw new Error(t("err.imageNotFound", { file }));
      return [file, bytes] as const;
    }),
  );
  // Never write an archive the import below would refuse.
  if (media.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0) > MAX_ARCHIVE - MAX_JSON) {
    throw new Error(t("err.archiveHugeUnpacked"));
  }
  for (const [file, bytes] of media) {
    entries[`media/${file}`] = [bytes, { level: 0 }];
  }
  return {
    bytes: await zipOff(entries),
    filename: `${safeId(quiz.title)}.justquiz`,
  };
}

/**
 * Validates the whole archive before writing anything, then stages media under
 * a draft id and lets the library rename it atomically.
 */
export async function importQuizBundle(
  storage: StorageAdapter,
  library: QuizLibrary,
  archive: Uint8Array,
): Promise<{ quiz: Quiz; id: string }> {
  if (archive.byteLength === 0 || archive.byteLength > MAX_ARCHIVE) {
    throw new Error(t("err.archiveEmptyOrHuge"));
  }
  let files: Record<string, Uint8Array>;
  let seen = 0;
  let count = 0;
  try {
    // Central-directory filter: a tiny deflate bomb cannot allocate past the
    // archive cap before the size checks below run.
    // Nothing is inflated here: this pass applies the limits to the central directory alone.
    unzipSync(archive, {
      filter: (file) => {
        count += 1;
        seen += file.originalSize;
        if (count > MAX_ENTRIES) throw new LimitError(t("err.archiveTooManyFiles"));
        if (file.originalSize > MAX_ARCHIVE || seen > MAX_ARCHIVE) {
          throw new LimitError(t("err.archiveHugeUnpacked"));
        }
        // Per type, before inflating: the archive cap alone lets quiz.json or an image reach it.
        if (file.name === "manifest.json" || file.name === "quiz.json") {
          if (file.originalSize > MAX_JSON) {
            throw new LimitError(t("err.fileTooBig", { name: file.name }));
          }
        } else {
          const name = file.name.slice("media/".length);
          if (file.originalSize > (VIDEO_NAME.test(name) ? MAX_VIDEO_BYTES : MAX_MEDIA)) {
            throw new LimitError(t("err.imageBadSize", { file: name }));
          }
        }
        return false;
      },
    });
    files = await unzipOff(archive);
  } catch (error) {
    if (error instanceof LimitError || error instanceof ZipWorkerError) throw error;
    throw new Error(t("err.zipUnreadable"), { cause: error });
  }

  let total = 0;
  for (const [name, bytes] of Object.entries(files)) {
    if (name === "media/" && bytes.byteLength === 0) continue;
    if (name === "manifest.json" || name === "quiz.json") {
      if (bytes.byteLength > MAX_JSON) throw new Error(t("err.fileTooBig", { name }));
      total += bytes.byteLength;
      continue;
    }
    if (!name.startsWith("media/")) throw new Error(t("err.archiveBadFile", { name }));
    const file = name.slice("media/".length);
    const video = VIDEO_NAME.test(file);
    if (!(video || MEDIA_NAME.test(file)) || file.includes("..")) {
      throw new Error(t("err.imageBadName", { file }));
    }
    if (bytes.byteLength < 1 || bytes.byteLength > (video ? MAX_VIDEO_BYTES : MAX_MEDIA)) {
      throw new Error(t("err.imageBadSize", { file }));
    }
    total += bytes.byteLength;
  }
  if (total > MAX_ARCHIVE) throw new Error(t("err.archiveHugeUnpacked"));

  const manifestBytes = files["manifest.json"];
  const quizBytes = files["quiz.json"];
  if (!manifestBytes || !quizBytes) throw new Error(t("err.bundleMissingJson"));
  const manifest = parseManifest(manifestBytes);

  let quizRaw: unknown;
  try {
    quizRaw = JSON.parse(strFromU8(quizBytes));
  } catch {
    throw new Error(t("err.quizJsonCorrupt"));
  }
  const quiz = parseQuiz(quizRaw, safeId(manifest.id || manifest.title));
  library.assertWritable(quiz);
  if (validateStructure(quiz).length > 0) throw new Error(t("err.bundleQuizInvalid"));
  const refs = refsFromQuiz(quiz);
  const declared = new Set(manifest.media);
  for (const file of refs) {
    if (!declared.has(file)) throw new Error(t("err.manifestMissingImage", { file }));
  }
  for (const file of declared) {
    if (!refs.includes(file)) throw new Error(t("err.manifestExtraImage", { file }));
    const bytes = files[`media/${file}`];
    if (!bytes) throw new Error(t("err.archiveMissingImage", { file }));
    if (VIDEO_NAME.test(file)) {
      if (!validVideo(file, bytes)) throw new Error(t("err.videoCorrupt", { file }));
      continue;
    }
    if (!magic(file, bytes)) throw new Error(t("err.imageCorrupt", { file }));
    // Header before decode: a tiny file can declare a gigantic canvas.
    if (!headerSizeAllowed(bytes)) throw new Error(t("err.imageUndecodable", { file }));
  }

  // Decode-check images in the browser so corrupt payloads never reach disk.
  if (typeof createImageBitmap === "function") {
    for (const file of refs) {
      if (VIDEO_NAME.test(file)) continue;
      const bytes = files[`media/${file}`] ?? new Uint8Array();
      try {
        const bitmap = await createImageBitmap(new Blob([bytes.slice().buffer]));
        const maxEdge = Math.max(bitmap.width, bitmap.height);
        bitmap.close();
        if (maxEdge < 1 || maxEdge > 8192) throw new Error("bad dimensions");
      } catch {
        throw new Error(t("err.imageUndecodable", { file }));
      }
    }
  }

  const draftId = `draft-${newSessionId()}`;
  try {
    for (const file of refs) {
      await storage.writeBytesAtomic(
        `media/${draftId}/${file}`,
        files[`media/${file}`] ?? new Uint8Array(),
      );
    }
    return await library.save(quiz, "", draftId);
  } catch (error) {
    await storage.remove(`media/${draftId}`);
    throw error;
  }
}
