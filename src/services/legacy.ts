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
  /** Legacy files that differed from an existing alias target and were archived instead of applied. */
  conflicts: string[];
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

async function archive(
  storage: StorageAdapter,
  name: string,
  report: LegacyReport,
  source = name,
): Promise<void> {
  let target = `${LEGACY_BACKUP_DIR}/${name}`;
  if ((await storage.readBytes(target)) !== null) {
    target = `${LEGACY_BACKUP_DIR}/${name}.${Date.now()}.bak`;
  }
  await storage.rename(source, target);
  report.archived.push(target);
}

function sameQuizContent(left: Quiz, right: Quiz, id: string): boolean {
  const normalize = (quiz: Quiz): Quiz => {
    const copy = { ...cloneQuiz(quiz), id };
    if (!copy.title.trim()) copy.title = id;
    return copy;
  };
  return serializeQuizText(normalize(left)) === serializeQuizText(normalize(right));
}

/** A media source still belongs to another live legacy file, so migration must not delete it. */
async function ownedByLiveQuiz(
  storage: StorageAdapter,
  source: string,
  currentPath: string,
): Promise<boolean> {
  if (!source) return false;
  const canonical = `${DATA_LAYOUT.quizzes}/${source}.json`;
  if (canonical !== currentPath && (await storage.readText(canonical)) !== null) return true;
  const flat = `${source}.json`;
  return flat !== currentPath && (await storage.readText(flat)) !== null;
}

async function cleanupMediaSources(
  storage: StorageAdapter,
  sources: string[],
  keepId: string,
  currentPath: string,
): Promise<void> {
  for (const source of new Set(sources)) {
    if (!source || source === keepId) continue;
    if (await ownedByLiveQuiz(storage, source, currentPath)) continue;
    await storage.remove(`${DATA_LAYOUT.media}/${source}`);
  }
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
  currentPath = "",
): Promise<string[]> {
  const copied: string[] = [];
  for (const source of [...new Set(sources)].filter(Boolean)) {
    if (source === targetId) continue;
    if (currentPath && (await ownedByLiveQuiz(storage, source, currentPath))) continue;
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
    conflicts: [],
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
      lower === DATA_LAYOUT.quizAliases ||
      lower === DATA_LAYOUT.snapshotGc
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

      const already = await resolveQuizAliasTarget(storage, originalId);
      let targetId = "";
      let reused = false;
      if (already) {
        const existingPath = `${DATA_LAYOUT.quizzes}/${already}.json`;
        const existingText = await storage.readText(existingPath);
        if (existingText !== null) {
          const existingRaw = parseJson(existingText);
          const existingQuiz =
            existingRaw === null
              ? null
              : { ...cloneQuiz(parseQuiz(existingRaw, already)), id: already };
          if (
            existingQuiz &&
            validateStructure(existingQuiz).length === 0 &&
            sameQuizContent(quiz, existingQuiz, already)
          ) {
            // Crash residue from a prior migration: finish media cleanup and archive the source.
            const copied = await copyLegacyMedia(storage, [originalId, sourceId], already, name);
            await archive(storage, name, report);
            await cleanupMediaSources(storage, copied, already, name);
          } else {
            // A real restored/conflicting legacy file: keep it in the backup, never delete it.
            await archive(storage, name, report);
            report.conflicts.push(name);
          }
          report.skipped.push(name);
          continue;
        }
        if (isQuizId(already) && !used.has(already)) {
          targetId = already;
          reused = true;
        }
      }
      if (!targetId) targetId = await freshId(storage, used, mint);
      used.add(targetId);
      const existingSourceAlias =
        sourceId !== originalId ? await resolveQuizAliasTarget(storage, sourceId) : null;
      const recordSourceAlias =
        sourceId !== originalId &&
        !(await ownedByLiveQuiz(storage, sourceId, name)) &&
        (existingSourceAlias === null || existingSourceAlias === targetId);
      const flatAliases: Record<string, string> = { [originalId]: targetId };
      if (recordSourceAlias) flatAliases[sourceId] = targetId;
      await recordQuizAliases(storage, flatAliases);
      // Copy media before writing the JSON: a failed copy must leave no target,
      // so the next boot retries instead of locking in a broken quiz.
      let copiedSources: string[] = [];
      try {
        copiedSources = await copyLegacyMedia(storage, [originalId, sourceId], targetId, name);
      } catch (error) {
        if (!reused) await storage.remove(`${DATA_LAYOUT.media}/${targetId}`);
        throw error;
      }
      try {
        await storage.writeTextAtomic(
          `${DATA_LAYOUT.quizzes}/${targetId}.json`,
          serializeQuizText({ ...cloneQuiz(parsed), id: targetId }),
        );
      } catch (error) {
        if (!reused) await storage.remove(`${DATA_LAYOUT.media}/${targetId}`);
        throw error;
      }
      report.renamed[originalId] = targetId;
      if (recordSourceAlias) report.renamed[sourceId] = targetId;
      await archive(storage, name, report);
      await cleanupMediaSources(storage, copiedSources, targetId, name);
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
          let newId = "";
          let reused = false;
          if (existing && existing !== rawId) {
            const existingPath = `${DATA_LAYOUT.quizzes}/${existing}.json`;
            const existingText = await storage.readText(existingPath);
            if (existingText !== null) {
              const existingRaw = parseJson(existingText);
              const existingQuiz =
                existingRaw === null
                  ? null
                  : { ...cloneQuiz(parseQuiz(existingRaw, existing)), id: existing };
              if (
                existingQuiz &&
                validateStructure(existingQuiz).length === 0 &&
                sameQuizContent(quiz, existingQuiz, existing)
              ) {
                // Crash residue from a prior migration: keep the target, finish media cleanup.
                const copiedSources = await copyLegacyMedia(
                  storage,
                  [rawId, targetId],
                  existing,
                  path,
                );
                await storage.remove(path);
                await cleanupMediaSources(storage, copiedSources, existing, path);
              } else {
                // A real restored/conflicting legacy file: keep it in the backup, never delete it.
                await archive(storage, name, report, path);
                report.skipped.push(name);
                report.conflicts.push(name);
              }
              continue;
            }
            if (isQuizId(existing) && !used.has(existing)) {
              newId = existing;
              reused = true;
            }
          }
          if (!newId) newId = await freshId(storage, used, mint);
          used.add(newId);
          // Record the alias before writing the target: a crash retries under the same id.
          const canonicalAliases: Record<string, string> = { [rawId]: newId };
          const recordTargetAlias =
            targetId !== rawId && !(await ownedByLiveQuiz(storage, targetId, path));
          if (recordTargetAlias) canonicalAliases[targetId] = newId;
          await recordQuizAliases(storage, canonicalAliases);
          let copiedSources: string[] = [];
          try {
            copiedSources = await copyLegacyMedia(storage, [rawId, targetId], newId, path);
          } catch (error) {
            if (!reused) await storage.remove(`${DATA_LAYOUT.media}/${newId}`);
            throw error;
          }
          try {
            await storage.writeTextAtomic(
              `${DATA_LAYOUT.quizzes}/${newId}.json`,
              serializeQuizText({ ...cloneQuiz(parsed), id: newId }),
            );
          } catch (error) {
            if (!reused) await storage.remove(`${DATA_LAYOUT.media}/${newId}`);
            throw error;
          }
          report.renamed[rawId] = newId;
          if (recordTargetAlias) report.renamed[targetId] = newId;
          report.rewritten.push(rawId);
          if (copiedSources.length > 0) report.mediaCopied.push(newId);
          await cleanupMediaSources(storage, copiedSources, newId, path);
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
        if (changed) {
          await storage.writeTextAtomic(
            DATA_LAYOUT.settings,
            stamped(serializeSettings(normalizeSettings(raw)), stampOf(text)),
          );
        }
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
