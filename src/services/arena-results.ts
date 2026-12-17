import type { ResultsFrame, ResultsSnapshot } from "../contracts/arena";
import type { StorageAdapter } from "../contracts/storage";
import { parseSnapshot } from "../core/results";
import { sha256Hex } from "./media";

type Ready = Extract<ResultsFrame, { t: "results_ready" }>;
type Chunk = Extract<ResultsFrame, { t: "results_chunk" }>;
export function assembleResults(meta: Ready) {
  const { snapshotId, bytes, chunks, sha256 } = meta;
  if (!Number.isInteger(chunks) || chunks < 1 || chunks > 2048 || bytes > 2_000_000)
    throw Error("size");
  const parts = new Map<number, string>();
  let length = 0;
  return async ({ snapshotId: id, i, data }: Chunk) => {
    if (
      id !== snapshotId ||
      !Number.isInteger(i) ||
      i < 0 ||
      i >= chunks ||
      typeof data !== "string"
    )
      throw Error("chunk");
    length += data.length - (parts.get(i)?.length ?? 0);
    if (length > bytes) throw Error("size");
    parts.set(i, data);
    if (parts.size !== chunks) return null;
    const json = Array.from({ length: chunks }, (_, n) => parts.get(n)).join("");
    const raw = new TextEncoder().encode(json);
    if (raw.length !== bytes || (await sha256Hex(raw)) !== sha256) throw Error("digest");
    const snapshot = parseSnapshot(json);
    if (snapshot.snapshotId !== snapshotId) throw Error("id");
    return { snapshot, sha256 };
  };
}

const folder = "arena-results";
function path(id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw Error("id");
  return folder + "/" + id + ".json";
}
export async function saveResults(store: StorageAdapter, snapshot: ResultsSnapshot) {
  if ((await store.info()).volatile) throw Error("volatile");
  const file = path(snapshot.snapshotId);
  const json = JSON.stringify(snapshot);
  const parsed = parseSnapshot(json);
  const existing = await store.readText(file);
  if (existing === json) return;
  if (existing !== null) {
    let same = false;
    try {
      same = JSON.stringify(parseSnapshot(existing)) === JSON.stringify(parsed);
    } catch {
      same = false;
    }
    if (same) return;
    throw Error("conflict");
  }
  await store.writeTextAtomic(file, json);
  if ((await store.readText(file)) !== json) throw Error("write");
}
export async function readResults(store: StorageAdapter, id: string) {
  const snapshot = parseSnapshot((await store.readText(path(id))) ?? "");
  if (snapshot.snapshotId !== id) throw Error("id");
  return snapshot;
}
export async function listResults(store: StorageAdapter) {
  const items = [];
  for (const file of await store.list(folder)) {
    if (!/^[a-f0-9]{32}\.json$/.test(file)) continue;
    const id = file.slice(0, -5);
    try {
      const s = await readResults(store, id);
      items.push({ id, title: s.quiz.title, date: s.endedAt, count: s.participants.length });
    } catch {
      items.push({ id, title: null, date: 0, count: 0 });
    }
  }
  return items.toSorted((a, b) => b.date - a.date);
}
export async function removeResults(store: StorageAdapter, id: string) {
  await store.remove(path(id));
}
