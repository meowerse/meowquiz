import {
  assertSafePath,
  type StorageAdapter,
  type StorageInfo,
  type StorageMeasure,
  type WriteGuard,
} from "../contracts/storage";
import { t } from "../i18n";

/**
 * Browser persistence on IndexedDB. Same-origin, async, and large enough for
 * imported images — unlike localStorage, which would hit the ~5 MB quota.
 */
const DB_NAME = "meowquiz";
const DB_VERSION = 1;
const STORE = "files";

type Entry = { kind: "text"; text: string } | { kind: "bytes"; bytes: ArrayBuffer };

function request<T>(source: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    source.addEventListener("success", () => resolve(source.result));
    source.addEventListener("error", () => reject(source.error ?? new Error(t("err.idbError"))));
  });
}

function completed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.addEventListener("complete", () => resolve());
    tx.addEventListener("error", () => reject(tx.error ?? new Error(t("err.idbError"))));
    tx.addEventListener("abort", () => reject(tx.error ?? new Error(t("err.idbAborted"))));
  });
}

function connectionLost(error: unknown): boolean {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "";
  return (
    name === "InvalidStateError" ||
    name === "TransactionInactiveError" ||
    name === "DatabaseClosedError"
  );
}

export class BrowserStorage implements StorageAdapter {
  private db: Promise<IDBDatabase> | null = null;

  private forget(opening: Promise<IDBDatabase>): void {
    if (this.db === opening) this.db = null;
  }

  private open(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    let failed = false;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let source: IDBOpenDBRequest;
      try {
        source = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      const fail = (error: unknown): void => {
        failed = true;
        reject(error instanceof Error ? error : new Error(t("err.idbOpenFailed")));
      };
      source.addEventListener("upgradeneeded", () => {
        if (!source.result.objectStoreNames.contains(STORE)) source.result.createObjectStore(STORE);
      });
      // Another open connection blocks a version change: fail this attempt instead of hanging
      // forever so the save queue reports the error and can retry.
      source.addEventListener("blocked", () => fail(new Error(t("err.idbOpenFailed"))));
      source.addEventListener("success", () => {
        const db = source.result;
        if (failed) {
          try {
            db.close();
          } catch {
            // already unusable
          }
          return;
        }
        db.addEventListener("versionchange", () => {
          this.forget(opening);
          try {
            db.close();
          } catch {
            // already closed
          }
        });
        db.addEventListener("close", () => this.forget(opening));
        resolve(db);
      });
      source.addEventListener("error", () =>
        fail(source.error ?? new Error(t("err.idbOpenFailed"))),
      );
    });
    this.db = opening;
    // A failed/blocked open must not poison retries: the next save may succeed once storage recovers.
    void opening.catch(() => this.forget(opening));
    return opening;
  }

  private async run<T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const opening = this.open();
      let db: IDBDatabase;
      try {
        db = await opening;
      } catch (error) {
        this.forget(opening);
        throw error;
      }
      let tx: IDBTransaction;
      try {
        tx = db.transaction(STORE, mode);
      } catch (error) {
        // A cached connection closed behind our back must not poison every later operation:
        // forget it and retry once on a fresh connection.
        this.forget(opening);
        try {
          db.close();
        } catch {
          // already closed
        }
        if (attempt === 0 && connectionLost(error)) continue;
        throw error;
      }
      try {
        const result = await work(tx.objectStore(STORE));
        await completed(tx);
        return result;
      } catch (error) {
        if (connectionLost(error)) {
          this.forget(opening);
          try {
            db.close();
          } catch {
            // already closed
          }
          if (attempt === 0) continue;
        }
        throw error;
      }
    }
  }

  async info(): Promise<StorageInfo> {
    return { root: t("storage.browserRoot"), portable: false, fallback: true };
  }

  async readText(path: string): Promise<string | null> {
    const entry = await this.run(
      "readonly",
      async (store) => (await request<Entry | undefined>(store.get(assertSafePath(path)))) ?? null,
    );
    if (entry?.kind === "text") return entry.text;
    if (entry?.kind === "bytes") return new TextDecoder().decode(entry.bytes);
    return null;
  }

  async writeTextAtomic(path: string, contents: string): Promise<void> {
    await this.run("readwrite", async (store) => {
      await request(
        store.put({ kind: "text", text: contents } satisfies Entry, assertSafePath(path)),
      );
    });
  }

  async writeTextIfAbsent(path: string, contents: string): Promise<boolean> {
    const safe = assertSafePath(path);
    return this.run("readwrite", async (store) => {
      const existing = await request<Entry | undefined>(store.get(safe));
      if (existing !== undefined) return false;
      await request(store.put({ kind: "text", text: contents } satisfies Entry, safe));
      return true;
    });
  }

  async writeTextIfNewer(
    path: string,
    contents: string,
    stamp: number,
    readStamp: (text: string | null) => number,
    _guard: WriteGuard,
  ): Promise<boolean> {
    const safe = assertSafePath(path);
    // The get and put share one readwrite transaction, serialized across all same-origin tabs.
    return this.run("readwrite", async (store) => {
      const entry = await request<Entry | undefined>(store.get(safe));
      const text =
        entry?.kind === "text"
          ? entry.text
          : entry?.kind === "bytes"
            ? new TextDecoder().decode(entry.bytes)
            : null;
      if (readStamp(text) >= stamp) return false;
      await request(store.put({ kind: "text", text: contents } satisfies Entry, safe));
      return true;
    });
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const entry = await this.run(
      "readonly",
      async (store) => (await request<Entry | undefined>(store.get(assertSafePath(path)))) ?? null,
    );
    if (entry?.kind === "bytes") return new Uint8Array(entry.bytes);
    if (entry?.kind === "text") return new TextEncoder().encode(entry.text);
    return null;
  }

  async writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
    const copy = bytes.slice().buffer;
    await this.run("readwrite", async (store) => {
      await request(
        store.put({ kind: "bytes", bytes: copy } satisfies Entry, assertSafePath(path)),
      );
    });
  }

  async remove(path: string): Promise<void> {
    const safe = assertSafePath(path);
    await this.run("readwrite", async (store) => {
      const keys = await request<IDBValidKey[]>(store.getAllKeys());
      const targets = keys.filter(
        (key) => typeof key === "string" && (key === safe || key.startsWith(`${safe}/`)),
      );
      for (const key of targets) store.delete(key);
    });
  }

  async removeTextIfEqual(path: string, expected: string): Promise<boolean> {
    const safe = assertSafePath(path);
    return this.run("readwrite", async (store) => {
      const entry = await request<Entry | undefined>(store.get(safe));
      const text =
        entry?.kind === "text"
          ? entry.text
          : entry?.kind === "bytes"
            ? new TextDecoder().decode(entry.bytes)
            : null;
      if (text !== expected) return false;
      await request(store.delete(safe));
      return true;
    });
  }

  async rename(from: string, to: string): Promise<void> {
    const source = assertSafePath(from);
    const target = assertSafePath(to);
    await this.run("readwrite", async (store) => {
      const keys = await request<IDBValidKey[]>(store.getAllKeys());
      const moving = keys.filter(
        (key): key is string =>
          typeof key === "string" && (key === source || key.startsWith(`${source}/`)),
      );
      for (const key of moving) {
        const entry = await request<Entry | undefined>(store.get(key));
        if (!entry) continue;
        store.put(entry, `${target}${key.slice(source.length)}`);
        store.delete(key);
      }
    });
  }

  async list(path: string): Promise<string[]> {
    const safe = assertSafePath(path);
    const prefix = `${safe}/`;
    return this.run("readonly", async (store) => {
      const keys = await request<IDBValidKey[]>(store.getAllKeys());
      const names = new Set<string>();
      for (const key of keys) {
        if (typeof key !== "string" || !key.startsWith(prefix)) continue;
        const head = key.slice(prefix.length).split("/")[0];
        if (head) names.add(head);
      }
      return [...names].toSorted();
    });
  }

  async listRoot(): Promise<string[]> {
    return this.run("readonly", async (store) => {
      const keys = await request<IDBValidKey[]>(store.getAllKeys());
      return keys.filter((key): key is string => typeof key === "string" && !key.includes("/"));
    });
  }

  async measure(path: string): Promise<StorageMeasure> {
    const safe = assertSafePath(path);
    const prefix = `${safe}/`;
    return this.run("readonly", async (store) => {
      const encoder = new TextEncoder();
      const size = (entry: Entry): number =>
        entry.kind === "bytes" ? entry.bytes.byteLength : encoder.encode(entry.text).byteLength;
      // A file path measures itself, without listing every key.
      const own = await request<Entry | undefined>(store.get(safe));
      if (own) return { files: 1, bytes: size(own) };
      const keys = await request<IDBValidKey[]>(store.getAllKeys());
      let files = 0;
      let bytes = 0;
      for (const key of keys) {
        if (typeof key !== "string" || !key.startsWith(prefix)) continue;
        const entry = await request<Entry | undefined>(store.get(key));
        if (!entry) continue;
        files += 1;
        bytes += size(entry);
      }
      return { files, bytes };
    });
  }

  async openFolder(): Promise<void> {}
}
