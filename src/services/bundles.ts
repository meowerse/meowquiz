import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import type { Quiz } from "../contracts/quiz";
import { makeId, newSessionId, safeId } from "../core/ids";
import { parseQuiz, serializeQuizText, validateStructure } from "../core/quiz";
import { headerSizeAllowed } from "../core/image-size";
import { refsFromQuiz } from "../core/rich-text";
import type { StorageAdapter } from "../contracts/storage";
import type { QuizLibrary } from "./library";

const MAX_JSON = 4 * 1024 * 1024;
const MAX_MEDIA = 16 * 1024 * 1024;
export const MAX_ARCHIVE = 64 * 1024 * 1024;
const MAX_ENTRIES = 400;
const MEDIA_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:webp|png|jpg|jpeg)$/i;

interface Manifest {
  app_version: string;
  exported_at: string;
  format: "justgame.quiz";
  format_version: 1;
  id: string;
  media: string[];
  schema: 2;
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
  if (bytes.byteLength > MAX_JSON) throw new Error("manifest.json слишком большой");
  let raw: unknown;
  try {
    raw = JSON.parse(strFromU8(bytes));
  } catch {
    throw new Error("manifest.json повреждён");
  }
  if (!isRecord(raw)) throw new Error("manifest.json повреждён");
  if (raw.format !== "justgame.quiz" || raw.format_version !== 1 || raw.schema !== 2) {
    throw new Error("Это не совместимый файл .justquiz");
  }
  if (typeof raw.title !== "string" || typeof raw.id !== "string") {
    throw new Error("В manifest.json нет названия набора");
  }
  if (!Array.isArray(raw.media) || !raw.media.every((file) => typeof file === "string")) {
    throw new Error("В manifest.json повреждён список изображений");
  }
  return raw as unknown as Manifest;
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
          schema: 2,
          title: quiz.title,
        } satisfies Manifest),
      ),
      { level: 6 },
    ],
    "quiz.json": [strToU8(serializeQuizText(quiz)), { level: 6 }],
  };
  // Images are already WebP/PNG/JPEG; storing them is much faster than
  // deflating compressed bytes and barely changes the archive size.
  const media = await Promise.all(
    refs.map(async (file) => {
      const bytes = await storage.readBytes(`media/${makeId(mediaId)}/${file}`);
      if (!bytes) throw new Error(`Не найдено изображение «${file}»`);
      return [file, bytes] as const;
    }),
  );
  for (const [file, bytes] of media) {
    entries[`media/${file}`] = [bytes, { level: 0 }];
  }
  return {
    bytes: zipSync(entries, { level: 6 }),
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
    throw new Error("Архив пустой или слишком большой");
  }
  let files: Record<string, Uint8Array>;
  let seen = 0;
  let count = 0;
  try {
    // Central-directory filter: a tiny deflate bomb cannot allocate past the
    // archive cap before the size checks below run.
    files = unzipSync(archive, {
      filter: (file) => {
        count += 1;
        seen += file.originalSize;
        if (count > MAX_ENTRIES) throw new Error("В архиве слишком много файлов");
        if (file.originalSize > MAX_ARCHIVE || seen > MAX_ARCHIVE) {
          throw new Error("Архив слишком большой после распаковки");
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof Error && /Архив|архиве/.test(error.message)) throw error;
    throw new Error("Не удалось прочитать ZIP-архив", { cause: error });
  }

  let total = 0;
  for (const [name, bytes] of Object.entries(files)) {
    if (name === "media/" && bytes.byteLength === 0) continue;
    if (name === "manifest.json" || name === "quiz.json") {
      if (bytes.byteLength > MAX_JSON) throw new Error(`${name} слишком большой`);
      total += bytes.byteLength;
      continue;
    }
    if (!name.startsWith("media/")) throw new Error(`Недопустимый файл в архиве: ${name}`);
    const file = name.slice("media/".length);
    if (!MEDIA_NAME.test(file) || file.includes("..")) {
      throw new Error(`Недопустимое имя изображения: ${file}`);
    }
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_MEDIA) {
      throw new Error(`Недопустимый размер изображения: ${file}`);
    }
    total += bytes.byteLength;
  }
  if (total > MAX_ARCHIVE) throw new Error("Архив слишком большой после распаковки");

  const manifestBytes = files["manifest.json"];
  const quizBytes = files["quiz.json"];
  if (!manifestBytes || !quizBytes) throw new Error("В архиве нет manifest.json или quiz.json");
  const manifest = parseManifest(manifestBytes);

  let quizRaw: unknown;
  try {
    quizRaw = JSON.parse(strFromU8(quizBytes));
  } catch {
    throw new Error("quiz.json повреждён");
  }
  const quiz = parseQuiz(quizRaw, safeId(manifest.id || manifest.title));
  if (validateStructure(quiz).length > 0) throw new Error("Набор в архиве не прошёл проверку");
  const refs = refsFromQuiz(quiz);
  const declared = new Set(manifest.media);
  for (const file of refs) {
    if (!declared.has(file)) throw new Error(`В manifest.json нет изображения «${file}»`);
  }
  for (const file of declared) {
    if (!refs.includes(file)) throw new Error(`manifest.json ссылается на лишнее «${file}»`);
    const bytes = files[`media/${file}`];
    if (!bytes) throw new Error(`В архиве нет изображения «${file}»`);
    if (!magic(file, bytes)) throw new Error(`Изображение «${file}» повреждено`);
    // Header before decode: a tiny file can declare a gigantic canvas.
    if (!headerSizeAllowed(bytes)) throw new Error(`Изображение «${file}» не декодируется`);
  }

  // Decode-check images in the browser so corrupt payloads never reach disk.
  if (typeof createImageBitmap === "function") {
    for (const file of refs) {
      const bytes = files[`media/${file}`] ?? new Uint8Array();
      try {
        const bitmap = await createImageBitmap(new Blob([bytes.slice().buffer]));
        const maxEdge = Math.max(bitmap.width, bitmap.height);
        bitmap.close();
        if (maxEdge < 1 || maxEdge > 8192) throw new Error("bad dimensions");
      } catch {
        throw new Error(`Изображение «${file}» не декодируется`);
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
