import type { DeviceState } from "../contracts/library";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { contentHash } from "../core/content-hash";
import { QuizLibrary } from "./library";
import { exportBackup, type BackupResult } from "./backup";
import { newUid, type SyncEngine } from "./library-sync";
import { MemoryStorage } from "./memory";
import { accountRoot, scoped } from "./scoped-storage";

/**
 * Device-level policy for the two spaces (spec 2.7-2.9): *This device* is the root storage and is
 * never touched here except by an explicit import/export; the cloud space is `accounts/<k>/`.
 */
const STATE = `${DATA_LAYOUT.accounts}/state.json`;

export async function readDevice(root: StorageAdapter): Promise<DeviceState> {
  try {
    const raw = JSON.parse((await root.readText(STATE)) ?? "null") as Partial<DeviceState> | null;
    return {
      active: raw?.active ?? null,
      locked: raw?.locked ?? [],
      ...(raw?.pendingLogout ? { pendingLogout: true as const } : {}),
    };
  } catch {
    return { active: null, locked: [] };
  }
}

export async function writeDevice(root: StorageAdapter, state: DeviceState): Promise<void> {
  await root.writeTextAtomic(STATE, JSON.stringify(state));
}

async function update(
  root: StorageAdapter,
  fn: (s: DeviceState) => DeviceState,
): Promise<DeviceState> {
  const next = fn(await readDevice(root));
  await writeDevice(root, next);
  return next;
}

/** Signing in: the account's space becomes active and is unlocked (the same `sub` returns to its data). */
export const activateSpace = (root: StorageAdapter, k: string): Promise<DeviceState> =>
  update(root, (s) => ({ ...s, active: k, locked: s.locked.filter((x) => x !== k) }));

/** Back to *This device* as the working space (the account stays signed in and its cache stays unlocked). */
export const viewDevice = (root: StorageAdapter): Promise<DeviceState> =>
  update(root, (s) => ({ ...s, active: null }));

/** Sign-out with unsynced data kept, or ACCOUNT_GONE: hidden, not listed, not playable. UI isolation only. */
export const lockSpace = (root: StorageAdapter, k: string): Promise<DeviceState> =>
  update(root, (s) => ({
    ...s,
    active: s.active === k ? null : s.active,
    locked: s.locked.includes(k) ? s.locked : [...s.locked, k],
  }));

/** Really removes the cache (saved game included) from this device. */
export async function removeSpace(root: StorageAdapter, k: string): Promise<DeviceState> {
  await root.remove(accountRoot(k));
  return update(root, (s) => ({
    ...s,
    active: s.active === k ? null : s.active,
    locked: s.locked.filter((x) => x !== k),
  }));
}

export const setPendingLogout = (root: StorageAdapter, pending: boolean): Promise<DeviceState> =>
  update(root, (s) => {
    const { pendingLogout: _drop, ...rest } = s;
    return pending ? { ...rest, pendingLogout: true } : rest;
  });

/** "Data locked for another account on this device": counts only, never titles. */
export async function lockedSummary(
  root: StorageAdapter,
): Promise<{ spaces: number; quizzes: number; bytes: number }> {
  const state = await readDevice(root);
  let quizzes = 0;
  let bytes = 0;
  for (const k of state.locked) {
    const space = accountRoot(k);
    quizzes += (await root.list(`${space}/${DATA_LAYOUT.quizzes}`)).filter((n) =>
      n.endsWith(".json"),
    ).length;
    bytes += (await root.measure(space)).bytes;
  }
  return { spaces: state.locked.length, quizzes, bytes };
}

async function copyMedia(
  from: StorageAdapter,
  fromDir: string,
  to: StorageAdapter,
  toDir: string,
): Promise<void> {
  for (const name of await from.list(fromDir)) {
    const bytes = await from.readBytes(`${fromDir}/${name}`);
    if (bytes) await to.writeBytesAtomic(`${toDir}/${name}`, bytes);
  }
}

/**
 * Re-keys one cloud quiz (file named by uid) into an ordinary title-id quiz in `target`: media
 * go to `media/<uid>/`, then the target library's draft-media path moves them to the title id and
 * resolves collisions, as `bundles.ts` does on import. No uid, no link.
 */
export async function rekeyToTitleId(
  space: StorageAdapter,
  uid: string,
  target: StorageAdapter,
): Promise<string | null> {
  const quiz = await new QuizLibrary(space, { stableIds: true }).load(uid);
  if (!quiz) return null;
  await copyMedia(space, `${DATA_LAYOUT.media}/${uid}`, target, `${DATA_LAYOUT.media}/${uid}`);
  return (await new QuizLibrary(target).save(quiz, "", uid)).id;
}

/** "Keep independent local copy": the chosen cloud quizzes become ordinary *This device* quizzes. */
export async function keepIndependentCopies(
  root: StorageAdapter,
  space: StorageAdapter,
  uids: string[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const uid of uids) {
    const id = await rekeyToTitleId(space, uid, root);
    if (id) ids.push(id);
  }
  return ids;
}

/** "Export cloud library": a normal `.mquiz` with title ids and no uid or sidecar data. */
export async function exportCloudLibrary(space: StorageAdapter): Promise<BackupResult> {
  const memory = new MemoryStorage();
  const lib = new QuizLibrary(space, { stableIds: true });
  for (const q of await lib.list()) await rekeyToTitleId(space, q.id, memory);
  return exportBackup(memory);
}

/**
 * "Add to cloud library" (explicit import). Copies doc + media into the account space under a new
 * uid; when the content already exists on the server (same hash as a known head) it links instead
 * of duplicating. Default = move: the device original is removed after the first successful push,
 * unless `keepCopy`.
 */
export async function importToCloud(opts: {
  root: StorageAdapter;
  space: StorageAdapter;
  engine: SyncEngine;
  localIds: string[];
  keepCopy: boolean;
}): Promise<string[]> {
  const { root, space, engine, localIds, keepCopy } = opts;
  const rootLib = new QuizLibrary(root);
  const known = new Map(
    Object.entries(engine.syncState.entries).map(([uid, e]) => [e.baseHash, uid]),
  );
  const uids: string[] = [];
  for (const id of localIds) {
    const quiz = await rootLib.load(id);
    if (!quiz) continue;
    const existing = known.get(await contentHash(quiz));
    if (existing) {
      if (!keepCopy) await rootLib.remove(id);
      uids.push(existing);
      continue;
    }
    const uid = newUid();
    await copyMedia(root, `${DATA_LAYOUT.media}/${id}`, space, `${DATA_LAYOUT.media}/${uid}`);
    await engine.userLibrary().save(quiz, uid);
    if (!keepCopy) await engine.recordMove(uid, id);
    uids.push(uid);
  }
  return uids;
}

const scopes = new WeakMap<StorageAdapter, string>();

/** The storage the host currently works in: the active account space, else the device root. */
export async function activeStorage(root: StorageAdapter): Promise<StorageAdapter> {
  const { active } = await readDevice(root);
  if (!active) return root;
  const space = scoped(root, accountRoot(active));
  scopes.set(space, active);
  return space;
}

/** Two `activeStorage` results for the same account are interchangeable (avoids re-rendering the projector). */
export const sameSpace = (a: StorageAdapter, b: StorageAdapter): boolean =>
  scopes.has(a) && scopes.get(a) === scopes.get(b);
