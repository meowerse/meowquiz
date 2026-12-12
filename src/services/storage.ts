import {
  assertSafePath,
  type StorageAdapter,
  type StorageInfo,
  type StorageMeasure,
} from "../contracts/storage";
import { getTauriInvoke } from "./shell";
import { BrowserStorage } from "./browser-storage";
import { MemoryStorage } from "./memory";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Desktop adapter over the portable `data/` folder, via the Rust commands. */
export class TauriStorage implements StorageAdapter {
  private readonly invoke: Invoke;

  constructor(invoke: Invoke) {
    this.invoke = invoke;
  }

  async info(): Promise<StorageInfo> {
    return this.invoke<StorageInfo>("get_storage_info");
  }

  async readText(path: string): Promise<string | null> {
    const bytes = await this.readBytes(path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  async writeTextAtomic(path: string, contents: string): Promise<void> {
    await this.writeBytesAtomic(path, new TextEncoder().encode(contents));
  }

  async writeTextIfNewer(
    path: string,
    contents: string,
    stamp: number,
    readStamp: (text: string | null) => number,
  ): Promise<boolean> {
    // Desktop atomic rename prevents torn files, but this comparison is NOT cross-process CAS.
    // Multiple desktop processes need a Rust-side lock before sharing a portable data root.
    if (readStamp(await this.readText(path)) >= stamp) return false;
    await this.writeTextAtomic(path, contents);
    return true;
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const bytes = await this.invoke<number[] | null>("read_bytes", {
      path: assertSafePath(path),
    });
    return bytes ? new Uint8Array(bytes) : null;
  }

  async writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
    await this.invoke<void>("write_bytes_atomic", {
      path: assertSafePath(path),
      bytes: Array.from(bytes),
    });
  }

  async remove(path: string): Promise<void> {
    await this.invoke<void>("remove_entry", { path: assertSafePath(path) });
  }

  async rename(from: string, to: string): Promise<void> {
    await this.invoke<void>("rename_entry", {
      from: assertSafePath(from),
      to: assertSafePath(to),
    });
  }

  async list(path: string): Promise<string[]> {
    return this.invoke<string[]>("list_dir", { path: assertSafePath(path) });
  }

  async listRoot(): Promise<string[]> {
    return this.invoke<string[]>("list_root");
  }

  async measure(path: string): Promise<StorageMeasure> {
    return this.invoke<StorageMeasure>("measure_dir", { path: assertSafePath(path) });
  }

  async openFolder(): Promise<void> {
    await this.invoke<void>("open_data_folder");
  }
}

/** Picks the best available backend: Tauri files, IndexedDB, then memory. */
export function createStorage(): StorageAdapter {
  const invoke = getTauriInvoke();
  if (invoke) return new TauriStorage(invoke);
  if (typeof indexedDB !== "undefined") return new BrowserStorage();
  return new MemoryStorage();
}
