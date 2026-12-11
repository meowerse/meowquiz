/**
 * One ordered, coalescing save queue per file (settings, current game).
 *
 * - `save()` is synchronous: it stamps the value, journals it (a synchronous copy that survives a
 *   reload that kills an in-flight IndexedDB transaction) and starts the write loop.
 * - While a write is in flight newer values replace the pending one: the final value is always
 *   written, intermediate ones may be skipped, writes never overlap, and order is preserved.
 * - A stamp is `max(now, storedStamp + 1, lastStamp + 1)`, assigned when the value is produced. A
 *   write whose stamp is older than the stamp stored by another tab is dropped (`onSuperseded`),
 *   so a stale delayed write never overwrites a newer one. A restored file from a faster clock
 *   cannot block later saves: `seed()` raises the floor after every load.
 * - A failed write keeps the value pending and reports it; it is retried by the next `save()` or
 *   `flush()`. Nothing pretends to be saved.
 */
export interface Journal<T> {
  put(stamp: number, value: T): void;
  clear(stamp: number): void;
}

export interface SaveQueueOptions<T> {
  /** Stamp currently stored on disk (0 when none). */
  readStamp: () => Promise<number>;
  write: (value: T, stamp: number) => Promise<void>;
  /** Called with the error, and with `null` once a retry succeeds. */
  onError?: (error: unknown) => void;
  onSaved?: () => void;
  onSuperseded?: () => void;
  journal?: Journal<T>;
  now?: () => number;
  /** Highest stamp already seen on disk at load. */
  seed?: number;
}

export interface SaveQueue<T> {
  save(value: T): void;
  /** Resolves when nothing is pending; `false` when the last write failed (value still pending). */
  flush(): Promise<boolean>;
  seed(stamp: number): void;
}

export function createSaveQueue<T>(options: SaveQueueOptions<T>): SaveQueue<T> {
  const now = options.now ?? (() => Date.now());
  let known = options.seed ?? 0;
  let last = 0;
  let pending: { value: T; stamp: number } | null = null;
  let running: Promise<void> | null = null;
  let halted = false;
  let failed = false;

  const drain = async (): Promise<void> => {
    while (pending && !halted) {
      const job = pending;
      pending = null;
      try {
        if ((await options.readStamp()) > job.stamp) {
          options.journal?.clear(job.stamp);
          options.onSuperseded?.();
          continue;
        }
        await options.write(job.value, job.stamp);
        known = Math.max(known, job.stamp);
        options.journal?.clear(job.stamp);
        if (failed && !pending) options.onSaved?.();
        failed = false;
      } catch (error) {
        // A newer value replaces the failed one; otherwise keep it for the retry.
        pending ??= job;
        failed = true;
        halted = true;
        options.onError?.(error);
      }
    }
  };

  const busy = (): boolean => !halted && (pending !== null || running !== null);

  const kick = (): Promise<void> => {
    running ??= drain().finally(() => {
      running = null;
      if (pending && !halted) void kick();
    });
    return running;
  };

  return {
    save(value) {
      const stamp = Math.max(now(), known + 1, last + 1);
      last = stamp;
      pending = { value, stamp };
      halted = false;
      try {
        options.journal?.put(stamp, value);
      } catch {
        // journal full or blocked: the queued write is still the primary path
      }
      void kick();
    },
    async flush() {
      halted = false;
      await kick();
      while (busy()) await kick();
      return !failed;
    },
    seed(stamp) {
      known = Math.max(known, stamp);
    },
  };
}
