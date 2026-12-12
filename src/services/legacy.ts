import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { makeId } from "../core/ids";
import type { Quiz } from "../contracts/quiz";
import { cloneQuiz, parseQuiz, serializeQuizText, validateStructure } from "../core/quiz";
import { refsFromQuiz } from "../core/rich-text";
import { normalizeSettings, serializeSettings } from "../core/settings";
import { stamped, stampOf } from "./persistence";
import type { QuizLibrary } from "./library";
import { t } from "../i18n";

/**
 * One-time, non-destructive import of the frozen Godot save tree.
 *
 * Godot 1.0 wrote `<root>/quizzes/<id>.json` (already schema 2) and older builds
 * wrote flat `<root>/<id>.json` with array/dict legacy shapes. Both are accepted
 * by `parseQuiz`, then rewritten as compact canonical schema 2. Existing newer
 * quizzes are never overwritten, and the flat source is archived to
 * `_legacy_backup/` only after the converted file is safely written.
 */
export const LEGACY_BACKUP_DIR = "_legacy_backup";
export const MAX_LEGACY_FILE = 8 * 1024 * 1024;

export interface LegacyReport {
  imported: string[];
  rewritten: string[];
  settings: boolean;
  archived: string[];
  skipped: string[];
  mediaCopied: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string | null): unknown {
  if (text === null || text.trim() === "" || text.length > MAX_LEGACY_FILE) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function archive(storage: StorageAdapter, name: string, report: LegacyReport): Promise<void> {
  let target = `${LEGACY_BACKUP_DIR}/${name}`;
  if ((await storage.readBytes(target)) !== null) {
    target = `${LEGACY_BACKUP_DIR}/${name}.${Date.now()}.bak`;
  }
  await storage.rename(name, target);
  report.archived.push(target);
}

async function copyMediaTree(storage: StorageAdapter, from: string, to: string): Promise<void> {
  for (const name of await storage.list(from)) {
    const bytes = await storage.readBytes(`${from}/${name}`);
    if (bytes) await storage.writeBytesAtomic(`${to}/${name}`, bytes);
    else await copyMediaTree(storage, `${from}/${name}`, `${to}/${name}`);
  }
}

/** Parses a legacy JSON file and normalises it to the current schema. */
export function parseLegacyQuiz(text: string, filename: string): Quiz {
  const id = makeId(filename.replace(/\.json$/i, "")) || t("quiz.fallbackId");
  const raw = parseJson(text);
  if (raw === null) throw new Error(t("err.notJson"));
  const parsed = parseQuiz(raw, id);
  if (!parsed.title.trim()) parsed.title = id;
  const quiz = { ...cloneQuiz(parsed), id };
  const errors = validateStructure(quiz);
  if (errors.length > 0) throw new Error(t("err.legacyInvalid", { errors: errors[0] ?? "" }));
  return quiz;
}

/**
 * Converts flat Godot files that sit directly in the active data root. The
 * browser has no flat files, so `listRoot` is harmless there.
 */
export async function migrateLegacyData(storage: StorageAdapter): Promise<LegacyReport> {
  const report: LegacyReport = {
    imported: [],
    rewritten: [],
    settings: false,
    archived: [],
    skipped: [],
    mediaCopied: [],
  };

  let names: string[];
  try {
    names = await storage.listRoot();
  } catch {
    return report;
  }

  // Settings first, so the first paint already uses migrated preferences.
  try {
    const hasCanonical = names.some((name) => name.toLowerCase() === DATA_LAYOUT.settings);
    if (hasCanonical) {
      const text = await storage.readText(DATA_LAYOUT.settings);
      const raw = parseJson(text);
      if (isRecord(raw)) {
        // Canonical form keeps the save-queue stamp: it is not a legacy difference.
        const canonical = stamped(serializeSettings(normalizeSettings(raw)), stampOf(text));
        if (canonical !== text) {
          await storage.writeTextAtomic(DATA_LAYOUT.settings, canonical);
          report.settings = true;
        }
      }
    } else {
      const legacyName = names.find((name) => name.toLowerCase() === "settings");
      const raw = legacyName ? parseJson(await storage.readText(legacyName)) : null;
      if (legacyName && isRecord(raw)) {
        await storage.writeTextAtomic(
          DATA_LAYOUT.settings,
          serializeSettings(normalizeSettings(raw)),
        );
        await archive(storage, legacyName, report);
        report.settings = true;
      }
    }
  } catch {
    // A broken settings file must never block the quiz import below.
  }

  for (const name of names) {
    const lower = name.toLowerCase();
    // Canonical root files and the extension-less legacy settings are handled
    // above or by the app itself, not as quizzes.
    if (lower === "settings.json" || lower === "settings" || lower === "session.json") continue;
    if (!lower.endsWith(".json")) continue;
    if (lower === "backup.json" || lower === "manifest.json" || lower === "quiz.json") {
      // Almost always an unpacked bundle, but report it instead of hiding it.
      report.skipped.push(name);
      continue;
    }
    const sourceId = makeId(name.slice(0, -5));
    if (!sourceId) continue;
    const target = `${DATA_LAYOUT.quizzes}/${sourceId}.json`;
    try {
      if ((await storage.readText(target)) !== null) {
        // Godot also leaves the flat source in place rather than overwriting.
        report.skipped.push(name);
        continue;
      }
      const raw = parseJson(await storage.readText(name));
      if (raw === null) {
        report.skipped.push(name);
        continue;
      }
      const parsed = parseQuiz(raw, sourceId);
      if (!parsed.title.trim()) parsed.title = sourceId;
      const quiz = { ...cloneQuiz(parsed), id: sourceId };
      if (validateStructure(quiz).length > 0) {
        report.skipped.push(name);
        continue;
      }

      // Copy media before writing the JSON: a failed copy must leave no target,
      // so the next boot retries instead of locking in a broken quiz.
      const originalId = name.slice(0, -5);
      if (originalId !== sourceId) {
        const sourceMedia = `${DATA_LAYOUT.media}/${originalId}`;
        if ((await storage.list(sourceMedia)).length > 0) {
          await copyMediaTree(storage, sourceMedia, `${DATA_LAYOUT.media}/${sourceId}`);
          report.mediaCopied.push(sourceId);
        }
      }
      await storage.writeTextAtomic(target, serializeQuizText(quiz));
      await archive(storage, name, report);
      report.imported.push(sourceId);
    } catch {
      report.skipped.push(name);
    }
  }

  // Godot also compacted legacy or pretty-printed files already living in
  // `quizzes/`. Rewrite only when the canonical text differs, so subsequent
  // boots perform zero writes; corrupt files are left untouched. Reads run in
  // parallel, matching `QuizLibrary.list()`'s own cost instead of serialising
  // one round trip per quiz.
  try {
    const quizNames = (await storage.list(DATA_LAYOUT.quizzes)).filter((name) =>
      name.toLowerCase().endsWith(".json"),
    );
    await Promise.all(
      quizNames.map(async (name) => {
        const id = name.slice(0, -5);
        const path = `${DATA_LAYOUT.quizzes}/${name}`;
        const targetId = makeId(id);
        try {
          const text = await storage.readText(path);
          const raw = parseJson(text);
          if (raw === null) return;
          // A sanitised filename (e.g. `con`) must own the same media folder
          // the runtime id will look up.
          if (targetId !== id) {
            const sourceMedia = `${DATA_LAYOUT.media}/${id}`;
            const targetMedia = `${DATA_LAYOUT.media}/${targetId}`;
            if (
              (await storage.list(targetMedia)).length === 0 &&
              (await storage.list(sourceMedia)).length > 0
            ) {
              await copyMediaTree(storage, sourceMedia, targetMedia);
              report.mediaCopied.push(targetId);
            }
          }
          const quiz = { ...cloneQuiz(parseQuiz(raw, targetId)), id: targetId };
          if (!quiz.title.trim()) quiz.title = targetId;
          if (validateStructure(quiz).length > 0) return;
          const canonical = serializeQuizText(quiz);
          if (canonical !== text) {
            await storage.writeTextAtomic(path, canonical);
            report.rewritten.push(id);
          }
        } catch {
          // Leave an unreadable quiz exactly as it is.
        }
      }),
    );
    report.rewritten.sort();
  } catch {
    // A missing quizzes directory just means there is nothing to rewrite.
  }

  return report;
}

/**
 * Editor import for a single old JSON file. Images live in sibling folders, so a
 * lone JSON with `[[img:…]]` tokens is rejected instead of importing broken
 * references; the full `data/` tree migration handles those.
 */
export async function importLegacyQuiz(
  library: QuizLibrary,
  text: string,
  filename: string,
): Promise<{ id: string; title: string }> {
  const quiz = parseLegacyQuiz(text, filename);
  if (refsFromQuiz(quiz).length > 0) {
    throw new Error(t("legacy.mediaNotice"));
  }
  const saved = await library.save(quiz);
  return { id: saved.id, title: saved.quiz.title };
}
