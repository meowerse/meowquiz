import {
  assertSafePath,
  type StorageAdapter,
  type StorageInfo,
  type StorageMeasure,
  type WriteGuard,
} from "../contracts/storage";

/** In-memory adapter: fast, deterministic, used by unit tests and as a last resort. */
export class MemoryStorage implements StorageAdapter {
  readonly files = new Map<string, Uint8Array>();

  async info(): Promise<StorageInfo> {
    return { root: "memory", portable: false, fallback: true, volatile: true };
  }

  async readText(path: string): Promise<string | null> {
    const bytes = this.files.get(assertSafePath(path));
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  async writeTextAtomic(path: string, contents: string): Promise<void> {
    this.files.set(assertSafePath(path), new TextEncoder().encode(contents));
  }

  async writeTextIfAbsent(path: string, contents: string): Promise<boolean> {
    const safe = assertSafePath(path);
    if (this.files.has(safe)) return false;
    this.files.set(safe, new TextEncoder().encode(contents));
    return true;
  }

  async writeTextIfNewer(
    path: string,
    contents: string,
    stamp: number,
    readStamp: (text: string | null) => number,
    _guard: WriteGuard,
  ): Promise<boolean> {
    const safe = assertSafePath(path);
    const bytes = this.files.get(safe);
    if (readStamp(bytes ? new TextDecoder().decode(bytes) : null) >= stamp) return false;
    await this.writeTextAtomic(safe, contents);
    return true;
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    return this.files.get(assertSafePath(path)) ?? null;
  }

  async writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
    this.files.set(assertSafePath(path), new Uint8Array(bytes));
  }

  async remove(path: string): Promise<void> {
    const safe = assertSafePath(path);
    this.files.delete(safe);
    const prefix = `${safe}/`;
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) this.files.delete(key);
    }
  }

  async removeTextIfEqual(path: string, expected: string): Promise<boolean> {
    const safe = assertSafePath(path);
    const bytes = this.files.get(safe);
    if (!bytes || new TextDecoder().decode(bytes) !== expected) return false;
    this.files.delete(safe);
    return true;
  }

  async rename(from: string, to: string): Promise<void> {
    const source = assertSafePath(from);
    const target = assertSafePath(to);
    const moves = [...this.files.entries()].filter(
      ([key]) => key === source || key.startsWith(`${source}/`),
    );
    for (const [key, value] of moves) {
      this.files.delete(key);
      this.files.set(`${target}${key.slice(source.length)}`, value);
    }
  }

  async list(path: string): Promise<string[]> {
    const safe = assertSafePath(path);
    const prefix = `${safe}/`;
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const head = rest.split("/")[0];
      if (head) names.add(head);
    }
    return [...names].toSorted();
  }

  async listRoot(): Promise<string[]> {
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (key.includes("/")) continue;
      names.add(key);
    }
    return [...names].toSorted();
  }

  async measure(path: string): Promise<StorageMeasure> {
    const safe = assertSafePath(path);
    const prefix = `${safe}/`;
    let files = 0;
    let bytes = 0;
    for (const [key, value] of this.files) {
      if (key !== safe && !key.startsWith(prefix)) continue;
      files += 1;
      bytes += value.byteLength;
    }
    return { files, bytes };
  }

  async openFolder(): Promise<void> {}
}
