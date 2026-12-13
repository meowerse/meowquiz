/**
 * Cloud library wire + local state (spec 2.4, 2.6). Zod-free on purpose (no zod in `src/`):
 * `library/protocol.ts` is the strict server schema, this file mirrors it with plain guards.
 */
export const UID = /^q_[0-9a-f]{32}$/;
export const MEDIA_NAME = /^[0-9a-f]{24}\.(webp|png|jpg|jpeg)$/;
export const isUid = (value: string): boolean => UID.test(value);

export interface Head {
  uid: string;
  rev: number;
  hash: string | null;
  deleted: boolean;
  bytes: number;
  updatedAt: number;
  seq: number;
}

export interface ChangesPage {
  gen: string;
  seq: number;
  more: boolean;
  reset?: true;
  items: Head[];
}

export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "SESSION_ENDED"
  | "FORBIDDEN"
  | "PREVIEW_ONLY"
  | "ACCOUNT_GONE"
  | "NOT_FOUND"
  | "CONFLICT"
  | "GEN_MISMATCH"
  | "MEDIA_MISSING"
  | "HASH_MISMATCH"
  | "QUIZ_INVALID"
  | "TOO_LARGE"
  | "QUOTA"
  | "RATE_LIMITED"
  | "RETRY_LATER"
  | "READ_ONLY"
  | "INTERNAL"
  | "NETWORK";

export type Res<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      status: number;
      code: ErrorCode;
      head?: Head;
      recent?: { rev: number; hash: string }[];
      missing?: string[];
      retryAfter?: number;
    };

/** The server surface the sync engine needs; `createHttpApi` (library-sync) is the real one. */
export interface SyncApi {
  changes(q: {
    since?: number;
    full?: boolean;
    after?: string;
    gen: string;
  }): Promise<Res<ChangesPage>>;
  get(uid: string, rev?: number): Promise<Res<{ head: Head; rev: number; doc: unknown }>>;
  put(
    uid: string,
    gen: string,
    body: { baseRev: number; hash: string; doc: unknown },
  ): Promise<Res<{ head: Head }>>;
  del(uid: string, baseRev: number, gen: string): Promise<Res<{ head: Head }>>;
  restore(
    uid: string,
    gen: string,
    body: { rev: number; baseRev: number },
  ): Promise<Res<{ head: Head }>>;
  revisions(
    uid: string,
  ): Promise<Res<{ rev: number; hash: string; bytes: number; createdAt: number }[]>>;
  missing(names: string[]): Promise<Res<{ missing: string[] }>>;
  putMedia(name: string, bytes: Uint8Array, sha256: string): Promise<Res<{ created: boolean }>>;
  getMedia(name: string): Promise<Res<Uint8Array>>;
}

/** `accounts/<k>/sync.json`. No base documents are kept (whole-quiz conflict copies only). */
export interface SyncEntry {
  baseRev: number;
  baseHash: string;
  /** Remote head that could not be applied (uid open in the editor); `hash: ""` = deleted remotely. */
  remote?: { rev: number; hash: string };
}
export interface SyncState {
  v: 1;
  sub: string;
  gen: string;
  cursor: number;
  entries: Record<string, SyncEntry>;
  /** Unlinked cloud copies: never auto-uploaded (R5). Only "Add to cloud library" mints a new uid. */
  detached: Record<string, string>;
  /** uid -> local device quiz id to remove after the first successful push (import = move). */
  /** import-as-move: cloud uid -> the device original and its content hash when recorded (I-6). */
  moves: Record<string, { id: string; hash: string; wire?: true }>;
}

/** `accounts/state.json`: which space is active and which are locked on this device. */
export interface DeviceState {
  active: string | null;
  pendingLogout?: true;
  locked: string[];
}
