import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { isQuizId, legacyQuizRef, makeId, newQuizId } from "../core/ids";
import { t } from "../i18n";

/**
 * Persistent legacy redirects: old title/slug/uid ids (and their old FNV route refs) map to the
 * immutable random local quiz id. Backups carry this root file; corrupt maps read as empty.
 */
export interface QuizAliases {
  v: 1;
  aliases: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseQuizAliases(text: string | null): Record<string, string> {
  try {
    const raw = JSON.parse(text ?? "null") as unknown;
    if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.aliases)) return {};
    const out: Record<string, string> = {};
    for (const [from, to] of Object.entries(raw.aliases)) {
      if (from && typeof to === "string" && to) out[from] = to;
    }
    return out;
  } catch {
    return {};
  }
}

export async function readQuizAliases(storage: StorageAdapter): Promise<Record<string, string>> {
  return parseQuizAliases(await storage.readText(DATA_LAYOUT.quizAliases));
}

function sortedAliases(aliases: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(aliases).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function serializeQuizAliases(aliases: Record<string, string>): string {
  return JSON.stringify({ v: 1, aliases: sortedAliases(aliases) } satisfies QuizAliases);
}

export async function writeQuizAliases(
  storage: StorageAdapter,
  aliases: Record<string, string>,
): Promise<void> {
  const text = serializeQuizAliases(aliases);
  if ((await storage.readText(DATA_LAYOUT.quizAliases)) === text) return;
  await storage.writeTextAtomic(DATA_LAYOUT.quizAliases, text);
}

const aliasWrites = new WeakMap<StorageAdapter, Promise<unknown>>();

function serializeWrite<T>(storage: StorageAdapter, task: () => Promise<T>): Promise<T> {
  const previous = aliasWrites.get(storage) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  aliasWrites.set(storage, next);
  void next.catch(() => undefined);
  return next;
}

/**
 * Adds redirects without losing concurrent additions: writes are serialized per adapter and
 * use exact-text CAS with a re-merge retry when another window/process wrote first.
 */
export function recordQuizAliases(
  storage: StorageAdapter,
  additions: Record<string, string>,
): Promise<Record<string, string>> {
  return serializeWrite(storage, async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const text = await storage.readText(DATA_LAYOUT.quizAliases);
      const aliases = parseQuizAliases(text);
      let changed = false;
      for (const [from, to] of Object.entries(additions)) {
        if (!from || !to || aliases[from] === to) continue;
        aliases[from] = to;
        changed = true;
      }
      if (!changed) return aliases;
      const nextText = serializeQuizAliases(aliases);
      if (nextText === text) return aliases;
      if (storage.writeTextIfNewer && text !== null) {
        const wrote = await storage.writeTextIfNewer(
          DATA_LAYOUT.quizAliases,
          nextText,
          1,
          (current) => (current === text ? 0 : Number.POSITIVE_INFINITY),
          { kind: "exact", expected: text },
        );
        if (wrote) return aliases;
        continue;
      }
      // shortcut: some platforms reject exact CAS creation of a missing alias file, so the
      // fallback writeTextAtomic + readback is not a CAS: two concurrent first writers can lose
      // one alias. Upgrade when atomic create-if-absent works on every storage adapter.
      await storage.writeTextAtomic(DATA_LAYOUT.quizAliases, nextText);
      if ((await storage.readText(DATA_LAYOUT.quizAliases)) === nextText) return aliases;
    }
    throw new Error(t("op.actionFailed"));
  });
}

/**
 * Resolves a stored quiz id or old route ref: direct id, alias key (old id), old hash of an
 * alias key, or old hash of a still-present legacy file. Returns null for an unknown ref.
 */
export async function resolveStoredQuizId(
  storage: StorageAdapter,
  ref: string,
): Promise<string | null> {
  if (!ref) return null;
  const names = (await storage.list(DATA_LAYOUT.quizzes))
    .filter((name) => name.toLowerCase().endsWith(".json"))
    .map((name) => name.slice(0, -5));
  const present = new Set(names);
  if (present.has(ref)) return ref;
  const aliases = await readQuizAliases(storage);
  if (aliases[ref]) return aliases[ref];
  for (const [oldId, nextId] of Object.entries(aliases)) {
    if (oldId === ref || legacyQuizRef(oldId) === ref) return nextId;
  }
  for (const id of names) {
    if (legacyQuizRef(id) === ref) return id;
  }
  return null;
}

/** Alias target of an old id/ref, even if its quiz file has since been deleted. */
export async function resolveQuizAliasTarget(
  storage: StorageAdapter,
  ref: string,
): Promise<string | null> {
  if (!ref) return null;
  const aliases = await readQuizAliases(storage);
  if (aliases[ref]) return aliases[ref];
  for (const [oldId, nextId] of Object.entries(aliases)) {
    if (legacyQuizRef(oldId) === ref) return nextId;
  }
  return null;
}

/** Fresh immutable local id that cannot collide with an existing quiz file, media folder or alias. */
export async function mintUniqueQuizId(
  storage: StorageAdapter,
  mint: () => string = newQuizId,
): Promise<string> {
  const aliases = await readQuizAliases(storage);
  const used = new Set(Object.values(aliases));
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const raw = mint();
    const id = makeId(raw);
    if (!id || !isQuizId(id) || used.has(id)) continue;
    if ((await storage.readText(`${DATA_LAYOUT.quizzes}/${id}.json`)) !== null) continue;
    if ((await storage.list(`${DATA_LAYOUT.media}/${id}`)).length > 0) continue;
    return id;
  }
  throw new Error(t("err.nameExhausted"));
}
