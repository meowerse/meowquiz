/** Object storage port (R2 in production). Keys are `lib/<sub>/m/<name>`. */
export interface BlobStore {
  /** Verifies `sha256` (full hex) when the backend can; a mismatch throws. */
  put(key: string, bytes: Uint8Array, sha256: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** Up to `limit` keys under `prefix`. */
  list(prefix: string, limit: number): Promise<string[]>;
  delete(keys: string[]): Promise<void>;
}

export const mediaKey = (sub: string, name: string): string => `lib/${sub}/m/${name}`;

/** Structural slice of `R2Bucket`. */
export interface R2Like {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { sha256?: string },
  ): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  list(options: { prefix: string; limit: number }): Promise<{ objects: { key: string }[] }>;
  delete(keys: string[]): Promise<void>;
}

export function r2Blob(bucket: R2Like): BlobStore {
  return {
    put: async (key, bytes, sha256) => {
      await bucket.put(key, bytes, { sha256 });
    },
    get: async (key) => {
      const object = await bucket.get(key);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
    list: async (prefix, limit) => (await bucket.list({ prefix, limit })).objects.map((o) => o.key),
    delete: (keys) => bucket.delete(keys),
  };
}

/** Test double: verifies the digest like R2 does. */
export class MemoryBlob implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array, sha256: string): Promise<void> {
    const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== sha256) throw new Error("sha256 mismatch");
    this.objects.set(key, new Uint8Array(bytes));
  }
  async get(key: string): Promise<Uint8Array | null> {
    return this.objects.get(key) ?? null;
  }
  async list(prefix: string, limit: number): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit);
  }
  async delete(keys: string[]): Promise<void> {
    for (const key of keys) this.objects.delete(key);
  }
}
