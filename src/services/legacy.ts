import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { isCloudQuizId, isQuizId, makeId, newQuizId } from "../core/ids";
import type { Quiz } from "../contracts/quiz";
import { cloneQuiz, parseQuiz, serializeQuizText, validateStructure } from "../core/quiz";
import { refsFromQuiz } from "../core/rich-text";
import { normalizeSettings, serializeSettings } from "../core/settings";
import { stamped, stampOf, redirectSavedSessionQuiz } from "./persistence";
import type { QuizLibrary } from "./library";
import { migrateEditorDraftIds } from "./editor-drafts";
import { readQuizAliases, recordQuizAliases, resolveQuizAliasTarget } from "./quiz-aliases";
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
  /** Old title/slug/uid id -> immutable local id created by this migration run. */
  renamed: Record<string, string>;
}

export interface LegacyOptions {
  /** Test seam; production uses a fresh random local id. */
  mintId?: () => string;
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

/** Fresh immutable local id not used by a quiz file, media folder, alias or earlier item. */
async function freshId(
  storage: StorageAdapter,
  used: Set<string>,
  mint: () => string,
): Promise<string> {
  const aliases = await readQuizAliases(storage);
  const taken = new Set([...used, ...Object.values(aliases)]);
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const id = makeId(mint());
    if (!isQuizId(id) || taken.has(id)) continue;
    if ((await storage.readText(`${DATA_LAYOUT.quizzes}/${id}.json`)) !== null) continue;
    if ((await storage.list(`${DATA_LAYOUT.media}/${id}`)).length > 0) continue;
    used.add(id);
    return id;
  }
  throw new Error(t("err.nameExhausted"));
}

/** Copies all existing old-id media folders into the new id; returns sources that had files. */
async function copyLegacyMedia(
  storage: StorageAdapter,
  sources: string[],
  targetId: string,
): Promise<string[]> {
  const copied: string[] = [];
  for (const source of [...new Set(sources)].filter(Boolean)) {
    if (source === targetId) continue;
    if ((await storage.list(`${DATA_LAYOUT.media}/${source}`)).length === 0) continue;
    await copyMediaTree(
      storage,
      `${DATA_LAYOUT.media}/${source}`,
      `${DATA_LAYOUT.media}/${targetId}`,
    );
    copied.push(source);
  }
  return copied;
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
 * Converts flat Godot files that sit directly in the active data root (the
 * browser has no flat files, so `listRoot` is harmless there) and migrates
 * legacy slug/title quiz ids to immutable random local ids, recording old ids
 * as aliases for old bookmarks, settings, sessions and editor drafts.
 */
export async function migrateLegacyData(
  storage: StorageAdapter,
  options: LegacyOptions = {},
): Promise<LegacyReport> {
  const mint = options.mintId ?? newQuizId;
  const used = new Set<string>();
  const report: LegacyReport = {
    imported: [],
    rewritten: [],
    settings: false,
    archived: [],
    skipped: [],
    mediaCopied: [],
    renamed: {},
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
    if (
      lower === "settings.json" ||
      lower === "settings" ||
      lower === "session.json" ||
      lower === DATA_LAYOUT.quizAliases
    )
      continue;
    if (!lower.endsWith(".json")) continue;
    if (lower === "backup.json" || lower === "manifest.json" || lower === "quiz.json") {
      // Almost always an unpacked bundle, but report it instead of hiding it.
      report.skipped.push(name);
      continue;
    }
    const originalId = name.slice(0, -5);
    const sourceId = makeId(originalId);
    if (!sourceId) continue;
    const legacyTarget = `${DATA_LAYOUT.quizzes}/${sourceId}.json`;
    try {
      if ((await storage.readText(legacyTarget)) !== null) {
        // Godot also leaves the flat source in place rather than overwriting.
        report.skipped.push(name);
        continue;
      }
      const already = await resolveQuizAliasTarget(storage, sourceId);
      if (already && (await storage.readText(`${DATA_LAYOUT.quizzes}/${already}.json`)) !== null) {
        await archive(storage, name, report);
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

      const targetId = await freshId(storage, used, mint);
      // Copy media before writing the JSON: a failed copy must leave no target,
      // so the next boot retries instead of locking in a broken quiz.
      let copiedSources: string[] = [];
      try {
        copiedSources = await copyLegacyMedia(storage, [originalId, sourceId], targetId);
      } catch (error) {
        await storage.remove(`${DATA_LAYOUT.media}/${targetId}`);
        throw error;
      }
      try {
        await storage.writeTextAtomic(
          `${DATA_LAYOUT.quizzes}/${targetId}.json`,
          serializeQuizText({ ...cloneQuiz(parsed), id: targetId }),
        );
      } catch (error) {
        await storage.remove(`${DATA_LAYOUT.media}/${targetId}`);
        throw error;
      }
      await recordQuizAliases(storage, {
        [sourceId]: targetId,
        ...(originalId !== sourceId ? { [originalId]: targetId } : {}),
      });
      report.renamed[sourceId] = targetId;
      if (originalId !== sourceId) report.renamed[originalId] = targetId;
      await archive(storage, name, report);
      for (const source of copiedSources) await storage.remove(`${DATA_LAYOUT.media}/${source}`);
      report.imported.push(targetId);
      if (copiedSources.length > 0) report.mediaCopied.push(targetId);
    } catch {
      report.skipped.push(name);
    }
  }

  // Canonical quiz files: migrate legacy title/slug ids to fresh immutable ids
  // (moving media and recording aliases), then compact stable quiz files only
  // when the canonical text differs so subsequent boots perform zero writes.
  // Cloud uid files (`q_...`) are already stable and are never renamed.
  try {
    const quizNames = (await storage.list(DATA_LAYOUT.quizzes)).filter((name) =>
      name.toLowerCase().endsWith(".json"),
    );
    for (const name of quizNames) {
      const rawId = name.slice(0, -5);
      const path = `${DATA_LAYOUT.quizzes}/${name}`;
      const targetId = makeId(rawId);
      try {
        const text = await storage.readText(path);
        const raw = parseJson(text);
        if (raw === null) continue;
        const stable = isQuizId(rawId) || isCloudQuizId(rawId);
        if (!stable) {
          const parsed = parseQuiz(raw, rawId);
          if (!parsed.title.trim()) parsed.title = rawId;
          const quiz = { ...cloneQuiz(parsed), id: rawId };
          if (validateStructure(quiz).length > 0) continue;
          const existing = await resolveQuizAliasTarget(storage, rawId);
          if (
            existing &&
            existing !== rawId &&
            (await storage.readText(`${DATA_LAYOUT.quizzes}/${existing}.json`)) !== null
          ) {
            // A prior migration crashed before deleting the legacy file; keep the target.
            await storage.remove(path);
            continue;
          }
          const newId = await freshId(storage, used, mint);
          let copiedSources: string[] = [];
          try {
            copiedSources = await copyLegacyMedia(storage, [rawId, targetId], newId);
          } catch (error) {
            await storage.remove(`${DATA_LAYOUT.media}/${newId}`);
            throw error;
          }
          try {
            await storage.writeTextAtomic(
              `${DATA_LAYOUT.quizzes}/${newId}.json`,
              serializeQuizText({ ...cloneQuiz(parsed), id: newId }),
            );
          } catch (error) {
            await storage.remove(`${DATA_LAYOUT.media}/${newId}`);
            throw error;
          }
          await recordQuizAliases(storage, {
            [rawId]: newId,
            ...(targetId !== rawId ? { [targetId]: newId } : {}),
          });
          report.renamed[rawId] = newId;
          if (targetId !== rawId) report.renamed[targetId] = newId;
          report.rewritten.push(rawId);
          if (copiedSources.length > 0) report.mediaCopied.push(newId);
          for (const source of copiedSources)
            await storage.remove(`${DATA_LAYOUT.media}/${source}`);
          await storage.remove(path);
          continue;
        }
        const quiz = { ...cloneQuiz(parseQuiz(raw, targetId)), id: targetId };
        if (!quiz.title.trim()) quiz.title = targetId;
        if (validateStructure(quiz).length > 0) continue;
        const canonical = serializeQuizText(quiz);
        if (canonical !== text) {
          await storage.writeTextAtomic(path, canonical);
          report.rewritten.push(rawId);
        }
      } catch {
        // Leave an unreadable quiz exactly as it is.
      }
    }
    report.rewritten.sort();
  } catch {
    // A missing quizzes directory just means there is nothing to rewrite.
  }

  const aliases = await readQuizAliases(storage);
  for (const [oldId, newId] of Object.entries(aliases)) {
    if (!oldId || oldId === newId) continue;
    await redirectSavedSessionQuiz(storage, oldId, newId).catch(() => undefined);
  }
  migrateEditorDraftIds(aliases);
  if (Object.keys(aliases).length > 0) {
    try {
      const text = await storage.readText(DATA_LAYOUT.settings);
      const raw = parseJson(text);
      if (isRecord(raw)) {
        let changed = false;
        for (const key of ["lastQuizId", "last_quiz_id"]) {
          const value = raw[key];
          if (typeof value === "string" && aliases[value]) {
            raw[key] = aliases[value];
            changed = true;
          }
        }
        if (changed) await storage.writeTextAtomic(DATA_LAYOUT.settings, JSON.stringify(raw));
      }
    } catch {
      // A broken settings file must never block quiz migration.
    }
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
