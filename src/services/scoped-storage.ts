import {
  assertSafePath,
  DATA_LAYOUT,
  type StorageAdapter,
  type StorageInfo,
  type StorageMeasure,
  type WriteGuard,
} from "../contracts/storage";

/**
 * A second data root inside the first: every path is prefixed, `listRoot()` lists the prefix.
 * `QuizLibrary`, media, backup and session code reuse it unchanged (spec 2.8). This is UI
 * isolation, not protection: anyone with the browser profile can read it.
 */
export function scoped(base: StorageAdapter, prefix: string): StorageAdapter {
  const root = assertSafePath(prefix);
  const conditionalWrite = base.writeTextIfNewer?.bind(base);
  const at = (path: string): string => `${root}/${assertSafePath(path)}`;
  return {
    info: async (): Promise<StorageInfo> => ({
      ...(await base.info()),
      root: `${(await base.info()).root}/${root}`,
    }),
    readText: (path) => base.readText(at(path)),
    writeTextAtomic: (path, contents) => base.writeTextAtomic(at(path), contents),
    writeTextIfAbsent: (path, contents) => base.writeTextIfAbsent(at(path), contents),
    ...(conditionalWrite
      ? {
          writeTextIfNewer: (
            path: string,
            contents: string,
            stamp: number,
            readStamp: (text: string | null) => number,
            guard: WriteGuard,
          ) => conditionalWrite(at(path), contents, stamp, readStamp, guard),
        }
      : {}),
    readBytes: (path) => base.readBytes(at(path)),
    writeBytesAtomic: (path, bytes) => base.writeBytesAtomic(at(path), bytes),
    remove: (path) => base.remove(at(path)),
    removeTextIfEqual: (path, expected) => base.removeTextIfEqual(at(path), expected),
    rename: (from, to) => base.rename(at(from), at(to)),
    list: (path) => base.list(at(path)),
    listRoot: () => base.list(root),
    measure: (path): Promise<StorageMeasure> => base.measure(at(path)),
    openFolder: () => base.openFolder(),
  };
}

/** `k = sha256Hex(sub)[0:32]`: path-safe, and no raw account id on disk. */
export async function accountKey(sub: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

export const accountRoot = (k: string): string => `${DATA_LAYOUT.accounts}/${k}`;

/** The cached raw account subject from a scoped account's sync state, if present. */
export async function spaceAccountSub(space: StorageAdapter): Promise<string | null> {
  try {
    const raw = JSON.parse((await space.readText("sync.json")) ?? "null") as {
      sub?: unknown;
    } | null;
    return typeof raw?.sub === "string" ? raw.sub : null;
  } catch {
    return null;
  }
}
