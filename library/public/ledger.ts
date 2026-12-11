import type { BlobStore } from "../blob";

/** Write-ahead takedown ledger (design section 7). R2 is not rewound by a D1 Time Travel restore. */
export type LedgerTarget = "live" | "review" | "quarantined" | "removed" | "unpublished";
export interface LedgerEntry {
  action: string;
  at: number;
  /** `null`: ban/unban only (no listing state change). */
  to: LedgerTarget | null;
  pids: string[];
  /** States the entry may be applied FROM, and each pid's `updated_at` when it was written (I3). */
  from: string[];
  base: Record<string, number>;
  /** Ban/unban anchor: `until` (null = unban), applied through the first pid's publisher. */
  ban?: { until: number | null };
  /** Target `purge_after` / `hold` so a replayed takedown is purged like the original. */
  pa?: number | null;
  hold?: 0 | 1;
}

const LEDGER_KEEP_MS = 90 * 86_400_000;
const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13).replace(/\D/g, "");
export const ledgerPrefix = (ms: number): string => `pub-ledger/${hourOf(ms)}/`;

/** Returns the object key; a failed put throws and the caller answers RETRY_LATER with nothing changed. */
export async function putLedger(
  blob: BlobStore,
  entry: LedgerEntry,
  rand8: string,
): Promise<string> {
  if (entry.pids.length === 0 || entry.pids.length > 50) throw new Error("ledger pids");
  const key = `${ledgerPrefix(entry.at)}${entry.at}.${rand8}`;
  const bytes = new TextEncoder().encode(JSON.stringify(entry));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  await blob.put(
    key,
    bytes,
    [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  );
  return key;
}

/**
 * Entries of the given hours, oldest first (the replay rule applies them in `at` order). Hours are read from the
 * OLDEST to the current one and at most `maxEntries` objects are downloaded in all, so a busy hour cannot spend a
 * cron budget on entries that will not be applied this run.
 */
export async function readLedger(
  blob: BlobStore,
  nowMs: number,
  hours = 2,
  /** Cron budget: charged 1 per list and per get; `false` stops reading (the rest is read next run). */
  take: (n: number) => boolean = () => true,
  maxEntries = Infinity,
  /** Budget charged per object download (a caller that applies each entry folds the apply cost in here). */
  getCost = 1,
): Promise<LedgerEntry[]> {
  const out: LedgerEntry[] = [];
  let gets = 0;
  for (let i = hours - 1; i >= 0; i--) {
    if (gets >= maxEntries || !take(1)) break;
    for (const key of await blob.list(ledgerPrefix(nowMs - i * 3_600_000), 1000)) {
      if (gets >= maxEntries || !take(getCost)) break;
      gets++;
      const bytes = await blob.get(key);
      if (!bytes) continue;
      try {
        out.push(JSON.parse(new TextDecoder().decode(bytes)) as LedgerEntry);
      } catch {
        // a torn object carries no information; skip it
      }
    }
  }
  return out.toSorted((a, b) => a.at - b.at);
}

/** Restore runbook: every entry since `sinceMs` (hour granularity). */
export async function readLedgerSince(
  blob: BlobStore,
  sinceMs: number,
  nowMs: number,
): Promise<LedgerEntry[]> {
  const out: LedgerEntry[] = [];
  for (let t = sinceMs; t <= nowMs + 3_600_000; t += 3_600_000)
    out.push(...(await readLedger(blob, t, 1)));
  const seen = new Set<string>();
  return out
    .filter(
      (e) =>
        !seen.has(`${e.at}.${e.action}.${e.pids.join()}`) &&
        seen.add(`${e.at}.${e.action}.${e.pids.join()}`),
    )
    .toSorted((a, b) => a.at - b.at);
}

/** Hourly cron: drop the ledger hour that just aged past 90 d (one list + one delete per run). */
export async function pruneLedger(blob: BlobStore, nowMs: number): Promise<void> {
  const keys = await blob.list(ledgerPrefix(nowMs - LEDGER_KEEP_MS), 1000);
  if (keys.length) await blob.delete(keys);
}
