import { test, expect } from "bun:test";
import { arenaDefaults } from "../core/arena";
import { buildSnapshot } from "../core/results";
import { MemoryStorage } from "./memory";
import { sha256Hex } from "./media";
import {
  assembleResults,
  saveResults,
  listResults,
  readResults,
  removeResults,
} from "./arena-results";

const snapshotId = "a".repeat(32);
const snapshot = buildSnapshot({
  snapshotId,
  createdAt: 20,
  startedAt: null,
  endedAt: 20,
  endReason: "host",
  settings: arenaDefaults("competition"),
  quiz: { title: "Quiz 🐱", quiz_rev: "rev", questions: [] },
  participants: [],
  answers: {},
  adjustments: [],
  skipped: [],
});
test("Arena chunks verify UTF-8 bytes, digest and ID before opening", async () => {
  const json = JSON.stringify(snapshot);
  const raw = new TextEncoder().encode(json);
  const sha256 = await sha256Hex(raw);
  const meta = { t: "results_ready" as const, snapshotId, bytes: raw.length, chunks: 2, sha256 };
  const assemble = assembleResults(meta);
  const split = json.indexOf("🐱") + 1;
  const first = { t: "results_chunk" as const, snapshotId, i: 0, data: json.slice(0, split) };
  const last = { ...first, i: 1, data: json.slice(split) };
  expect(await assemble(last)).toBeNull();
  expect(await assemble(last)).toBeNull();
  expect(await assemble(first)).toEqual({ snapshot, sha256 });
  await expect(assemble({ ...first, snapshotId: "b".repeat(32) })).rejects.toThrow("chunk");
  await expect(
    assembleResults({ ...meta, chunks: 1, sha256: "bad" })({ ...first, data: json }),
  ).rejects.toThrow("digest");
  expect(() => assembleResults({ ...meta, bytes: 2000001 })).toThrow("size");
});
test("Arena history refuses volatile, conflicting and lost writes and can reopen and delete a save", async () => {
  const store = new MemoryStorage();
  await expect(saveResults(store, snapshot)).rejects.toThrow("volatile");
  store.info = async () => ({ portable: false, root: "test", fallback: false });
  await saveResults(store, snapshot);
  await saveResults(store, snapshot);
  expect(await readResults(store, snapshotId)).toEqual(snapshot);
  const legacyJson = JSON.stringify({
    ...snapshot,
    settings: { ...snapshot.settings, preset: undefined },
  });
  store.files.set(`arena-results/${snapshotId}.json`, new TextEncoder().encode(legacyJson));
  await saveResults(store, snapshot);
  expect(await store.readText(`arena-results/${snapshotId}.json`)).not.toContain('"preset"');
  expect(await readResults(store, snapshotId)).toEqual(snapshot);
  expect(await listResults(store)).toEqual([
    { id: snapshotId, title: snapshot.quiz.title, date: 20, count: 0 },
  ]);
  await expect(saveResults(store, { ...snapshot, createdAt: 21 })).rejects.toThrow("conflict");
  store.files.set(`arena-results/${snapshotId}.json`, new TextEncoder().encode("{broken"));
  await expect(saveResults(store, snapshot)).rejects.toThrow("conflict");
  await removeResults(store, snapshotId);
  expect(await listResults(store)).toEqual([]);
  store.writeTextAtomic = async () => {};
  await expect(saveResults(store, snapshot)).rejects.toThrow("write");
});
