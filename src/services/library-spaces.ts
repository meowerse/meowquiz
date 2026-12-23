import { blockedMessage, blockedOnline } from "./text-only";
import { t } from "../i18n";
import { makeId, newSessionId } from "../core/ids";
import type { Quiz } from "../contracts/quiz";
import type { DeviceState } from "../contracts/library";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import { refsFromQuiz } from "../core/rich-text";
import { serializeQuiz } from "../core/quiz";
import { contentHash } from "../core/content-hash";
import { QuizLibrary } from "./library";
import { postLogout } from "./library-api";
import { exportBackup, type BackupResult } from "./backup";
import { newUid, type SyncEngine, type Unsynced } from "./library-sync";
import { MemoryStorage } from "./memory";
import { accountRoot, scoped, spaceAccountSub } from "./scoped-storage";
import { clearEditorDrafts, editorDrafts } from "./editor-drafts";
import { dropJournal } from "./persistence";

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

/** Really removes the cache (saved game and unsaved editor drafts included) from this device. */
export async function removeSpace(root: StorageAdapter, k: string): Promise<DeviceState> {
  const legacySub = await spaceAccountSub(scoped(root, accountRoot(k)));
  await root.remove(accountRoot(k));
  clearEditorDrafts(k);
  dropJournal(k, legacySub ?? undefined);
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

/** Only carry media owned by this version. A saved quiz and its draft can share a folder. */
async function copyToDevice(
  space: StorageAdapter,
  mediaId: string,
  quiz: Quiz,
  target: StorageAdapter,
): Promise<string> {
  // Stage separately: even a uid can be the title of an existing device quiz.
  const stage = `draft-${newSessionId()}`;
  try {
    const from = `${DATA_LAYOUT.media}/${makeId(mediaId)}`;
    const refs = new Set(refsFromQuiz(quiz));
    // A hand-typed token may never have had an attachment. Preserve the text either way.
    for (const file of await space.list(from)) {
      if (!refs.has(file)) continue;
      const bytes = await space.readBytes(`${from}/${file}`);
      if (!bytes) throw new Error(t("err.imageNotFound", { file }));
      await target.writeBytesAtomic(`${DATA_LAYOUT.media}/${stage}/${file}`, bytes);
    }
    const title = quiz.title.trim() || t("quiz.newTitle");
    return (await new QuizLibrary(target).save({ ...quiz, title }, "", stage)).id;
  } catch (error) {
    await target.remove(`${DATA_LAYOUT.media}/${stage}`);
    throw error;
  }
}

export async function rekeyToLocalId(
  space: StorageAdapter,
  uid: string,
  target: StorageAdapter,
): Promise<string | null> {
  const quiz = await new QuizLibrary(space, { stableIds: true }).load(uid);
  return quiz ? copyToDevice(space, uid, quiz, target) : null;
}

/** "Keep independent local copy": the chosen cloud quizzes become ordinary *This device* quizzes. */
export async function keepIndependentCopies(
  root: StorageAdapter,
  space: StorageAdapter,
  changes: Unsynced[],
  draftScope: string,
): Promise<string[]> {
  if ((await root.info()).volatile) throw new Error(t("library.signOutCopyFailed"));
  const drafts = editorDrafts(draftScope);
  const ids: string[] = [];
  for (const { uid, kind, filename } of changes) {
    if (kind === "delete") continue;
    if (kind === "draft") {
      const draft = drafts.read(uid);
      if (!draft) throw new Error(t("library.signOutCopyFailed"));
      ids.push(await copyToDevice(space, draft.mediaId, draft.quiz, root));
      continue;
    }
    if (kind !== "invalid") {
      const id = await rekeyToLocalId(space, uid, root);
      if (!id) throw new Error(t("library.signOutCopyFailed"));
      ids.push(id);
      continue;
    }
    // Do not parse, normalise or replace a different file when recovering damaged data.
    if (!filename || filename.slice(0, -5) !== uid || !filename.toLowerCase().endsWith(".json"))
      throw new Error(t("library.signOutCopyFailed"));
    const bytes = await space.readBytes(`${DATA_LAYOUT.quizzes}/${filename}`);
    if (!bytes) throw new Error(t("library.signOutCopyFailed"));
    let name = makeId(`recovered-${uid}`);
    // Check exactly the path we write. Applying makeId twice can strip another .json suffix.
    while (
      (await root.readBytes(`${DATA_LAYOUT.quizzes}/${name}.json`)) !== null ||
      (await root.list(`${DATA_LAYOUT.media}/${name}`)).length
    )
      name = `recovered-${newSessionId()}`;
    if (uid) {
      const dir = `${DATA_LAYOUT.media}/${uid}`;
      for (const file of await space.list(dir)) {
        const data = await space.readBytes(`${dir}/${file}`);
        if (!data) throw new Error(t("library.signOutCopyFailed"));
        await root.writeBytesAtomic(`${DATA_LAYOUT.media}/${name}/${file}`, data);
      }
    }
    await root.writeBytesAtomic(`${DATA_LAYOUT.quizzes}/${name}.json`, bytes);
    ids.push(name);
  }
  return ids;
}

/** "Export cloud library": a normal `.mquiz` with fresh immutable local ids and no uid or sidecar data. */
export async function exportCloudLibrary(space: StorageAdapter): Promise<BackupResult> {
  const memory = new MemoryStorage();
  const lib = new QuizLibrary(space, { stableIds: true });
  for (const q of await lib.list()) await rekeyToLocalId(space, q.id, memory);
  return exportBackup(memory);
}

/**
 * "Add to cloud library" (explicit import). Copies doc + media into the account space under a new
 * uid; when the content already exists on the server (same hash as a known head) it links instead
 * of duplicating. Default = COPY: the device original stays. With `removeOriginal` it is removed only
 * after the first push ack (and only if it was not edited meanwhile), so an interrupted import or a
 * refused push (quota) never costs the original.
 */
export async function importToCloud(opts: {
  root: StorageAdapter;
  space: StorageAdapter;
  engine: SyncEngine;
  localIds: string[];
  removeOriginal: boolean;
}): Promise<string[]> {
  const { root, space, engine, localIds, removeOriginal } = opts;
  const rootLib = new QuizLibrary(root);
  const known = new Map(
    Object.entries(engine.syncState.entries).map(([uid, e]) => [e.baseHash, uid]),
  );
  const uids: string[] = [];
  for (const id of localIds) {
    const quiz = await rootLib.loadLossless(id);
    if (!quiz) throw new Error(t("err.quizJsonCorrupt"));
    if (blockedOnline(quiz)) throw new Error(blockedMessage(quiz));
    const sourceId = quiz.id;
    const hash = await contentHash(serializeQuiz(quiz));
    const existing = known.get(hash);
    if (existing) {
      if (removeOriginal) {
        const current = await rootLib.loadLossless(id);
        if (current && (await contentHash(serializeQuiz(current))) === hash)
          await rootLib.remove(id);
      }
      uids.push(existing);
      continue;
    }
    const uid = newUid();
    await copyMedia(root, `${DATA_LAYOUT.media}/${sourceId}`, space, `${DATA_LAYOUT.media}/${uid}`);
    await engine.userLibrary().save(quiz, uid);
    if (removeOriginal) await engine.recordMove(uid, id, hash);
    uids.push(uid);
  }
  return uids;
}

/** Derived "In cloud" badge: local quizzes whose content hash equals a synced cloud head. No stored link. */
export async function inCloudIds(
  root: StorageAdapter,
  engine: Pick<SyncEngine, "syncState">,
): Promise<Set<string>> {
  const heads = new Set(Object.values(engine.syncState.entries).map((e) => e.baseHash));
  const rootLib = new QuizLibrary(root);
  const out = new Set<string>();
  for (const { id } of await rootLib.list()) {
    const quiz = await rootLib.loadLossless(id);
    if (quiz && heads.has(await contentHash(serializeQuiz(quiz)))) out.add(id);
  }
  return out;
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

/**
 * Boot identity (I-4): a queued logout is finished first, and while it is still pending the live
 * cookie must NOT unlock anything: the session counts as signed out until the server confirms.
 * The marker is re-read after the session answer: a sign-out that started while the request was in
 * flight (this tab or another) wins over the answer.
 */
export async function bootSession<S extends { state: string }>(
  root: StorageAdapter,
  logout: () => Promise<boolean>,
  session: () => Promise<S>,
): Promise<{ dev: DeviceState; session: S | { state: "out" } }> {
  let dev = await readDevice(root);
  if (dev.pendingLogout && (await logout())) dev = await setPendingLogout(root, false);
  if (dev.pendingLogout) return { dev, session: { state: "out" } };
  const answer = await session();
  const after = await readDevice(root);
  return after.pendingLogout ? { dev: after, session: { state: "out" } } : { dev, session: answer };
}

/**
 * Before leaving for a sign-in: a still-queued logout is sent first, or it would end the NEW
 * session on the return. False = the logout could not be confirmed; do not start the sign-in.
 */
export async function settlePendingLogout(
  root: StorageAdapter,
  logout: () => Promise<boolean> = postLogout,
): Promise<boolean> {
  if (!(await readDevice(root)).pendingLogout) return true;
  if (!(await logout())) return false;
  await setPendingLogout(root, false);
  return true;
}

/**
 * THE sign-out (spec 2.9, Addendum 7), used by the library shell and the Online panel alike, on the
 * ROOT storage whichever space is viewed. Order matters:
 *  1. one durable write: `pendingLogout` + the account space locked. A tab closed from here on is
 *     finished by the next boot, which honours the marker before the live cookie;
 *  2. `forget`: the host identity ends and room sockets close;
 *  3. stop sync; in `remove` mode delete the cache;
 *  4. the network logout (`keepalive`); only a confirmed logout clears the marker.
 */
export async function finishSignOut(
  root: StorageAdapter,
  engine: { stop(): Promise<void> } | undefined,
  k: string | null,
  mode: "lock" | "remove",
  forget?: () => void,
): Promise<void> {
  await update(root, (s) => ({
    ...s,
    active: s.active === k ? null : s.active,
    locked: k && !s.locked.includes(k) ? [...s.locked, k] : s.locked,
    pendingLogout: true,
  }));
  forget?.();
  await engine?.stop();
  if (k && mode === "remove") await removeSpace(root, k);
  if (await postLogout()) await setPendingLogout(root, false);
}
