import { describe, expect, test } from "bun:test";
import type { SyncApi } from "../src/contracts/library";
import { contentHash } from "../src/core/content-hash";
import { makeLibrary, SUB } from "./test-harness";
import { device, libraryApi, PNG, sha, uid } from "./test-sync";

const A = uid(1);
type Method = keyof SyncApi;

/** A device whose chosen API call hangs, before or after the server handled it, until released. */
function slowDevice(server: ReturnType<typeof makeLibrary>) {
  const faults = { dropAck: 0, down: null, puts: 0, deletes: 0, mediaPuts: 0, mediaGets: 0 };
  let held: { method: Method; reached: () => void; gate: Promise<void> } | null = null;
  const api = new Proxy(libraryApi(server.lib, SUB, faults), {
    get(target, method: Method) {
      const call = target[method] as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]) => {
        const result = await call(...args);
        if (held?.method === method) {
          const { reached, gate } = held;
          held = null;
          reached();
          await gate;
        }
        return result;
      };
    },
  });
  /** The next `method` answer stays on the wire until `go()`. */
  const hold = (method: Method) => {
    const { promise: gate, resolve: go } = Promise.withResolvers<void>();
    const { promise: reached, resolve } = Promise.withResolvers<void>();
    held = { method, reached: resolve, gate };
    return { reached, go };
  };
  return { ...device(server, { api }), faults, hold };
}

/** Fails instead of hanging when an editor action waits for the held network call. */
const now = <T>(action: Promise<T>): Promise<T> =>
  Promise.race([
    action,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("waited for the network")), 300),
    ),
  ]);

/** Both devices hold A at rev 1; B has pushed rev 2. */
async function remoteAhead(image?: Uint8Array) {
  const server = makeLibrary();
  const a = slowDevice(server);
  const b = device(server);
  await a.write(A, "T", "base");
  await a.engine.syncNow();
  await b.engine.start();
  await b.write(A, "T", "remote edit", image);
  await b.engine.syncNow();
  return { server, a, b };
}

const files = async (d: ReturnType<typeof device>): Promise<string[]> =>
  Promise.all(
    (await d.storage.list("quizzes")).map(async (n) => (await d.read(n.slice(0, -5))) ?? ""),
  );
const holding = (texts: string[], part: string): number =>
  texts.filter((t) => t.includes(part)).length;

describe("editor actions do not wait for the network", () => {
  for (const method of ["changes", "get"] as const)
    test(`open, duplicate, switch and delete finish while ${method} hangs`, async () => {
      const { a } = await remoteAhead();
      const B = uid(2);
      await a.write(B, "Other", "other");
      const net = a.hold(method);
      const sync = a.engine.syncNow();
      await net.reached;
      const lib = a.engine.userLibrary();
      const first = await now(a.engine.openInEditor(B));
      const copy = await now(lib.duplicate(B));
      const second = await now(a.engine.openInEditor(copy));
      await now(first.release());
      await now(lib.remove(copy));
      await now(second.release());
      const draft = await lib.load(B);
      if (!draft) throw new Error("load");
      const third = await now(a.engine.openInEditor(B));
      expect((await now(a.engine.editorSave(third, draft, B))).conflicted).toBe(false);
      await now(third.release());
      net.go();
      await sync;
      await a.engine.syncNow();
      expect(a.engine.snapshot).toMatchObject({ status: "idle", pending: 0 });
      expect(await a.read(A)).toContain("remote edit");
      expect(await a.read(copy)).toBeNull();
    });
});

describe("a network answer is judged again before it touches a file", () => {
  test("opened during its download: the file stays, the save keeps both texts", async () => {
    const { a, b } = await remoteAhead();
    const net = a.hold("get");
    const sync = a.engine.syncNow();
    await net.reached;
    const handle = await now(a.engine.openInEditor(A));
    net.go();
    await sync;
    expect(await a.read(A)).toBe(handle.text);
    expect(handle.openHash).toBe(await contentHash(JSON.parse(handle.text ?? "null")));
    expect(a.engine.remoteChanged(A)).toBe(true);
    const draft = await a.engine.library.load(A);
    if (!draft?.themes[0]) throw new Error("load");
    draft.themes[0].questions[0] = { type: "text", text: "my draft", answer: "a" };
    expect((await a.engine.editorSave(handle, draft, A)).conflicted).toBe(false);
    await handle.release();
    await a.engine.syncNow();
    await b.engine.syncNow();
    for (const d of [a, b]) {
      expect(holding(await files(d), "my draft")).toBe(1);
      expect(holding(await files(d), "remote edit")).toBe(1);
    }
  });

  test("opened, saved and closed during its download: the edit becomes a conflict copy", async () => {
    const { a } = await remoteAhead();
    const net = a.hold("get");
    const sync = a.engine.syncNow();
    await net.reached;
    await now(a.write(A, "T", "quick edit"));
    net.go();
    await sync;
    expect(await a.read(A)).toContain("remote edit");
    expect(holding(await files(a), "quick edit")).toBe(1);
    expect(a.events.filter((e) => e.kind === "conflict-copy").length).toBe(1);
  });

  test("a remote delete waits for a quiz opened while the change list was on the wire", async () => {
    const server = makeLibrary();
    const a = slowDevice(server);
    const b = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    await b.engine.start();
    await b.engine.userLibrary().remove(A);
    await b.engine.syncNow();
    const net = a.hold("changes");
    const sync = a.engine.syncNow();
    await net.reached;
    const handle = await now(a.engine.openInEditor(A));
    net.go();
    await sync;
    expect(await a.read(A)).toBe(handle.text);
    await handle.release();
    expect(await a.read(A)).toBeNull();
  });

  test("deleted during its own upload: the delete reaches the server and stays", async () => {
    const server = makeLibrary();
    const a = slowDevice(server);
    const b = device(server);
    await a.write(A, "T", "base");
    const net = a.hold("put");
    const sync = a.engine.syncNow();
    await net.reached;
    await now(a.engine.userLibrary().remove(A));
    net.go();
    await sync;
    await a.engine.syncNow();
    await a.engine.syncNow();
    await b.engine.start();
    expect(await a.read(A)).toBeNull();
    expect(await b.read(A)).toBeNull();
    expect(a.engine.syncState.entries[A]).toBeUndefined();
  });

  test("edited during its own upload: the newer text is still dirty and is pushed next", async () => {
    const server = makeLibrary();
    const a = slowDevice(server);
    const b = device(server);
    await a.write(A, "T", "first");
    const net = a.hold("put");
    const sync = a.engine.syncNow();
    await net.reached;
    await now(a.write(A, "T", "second"));
    net.go();
    await sync;
    await a.engine.syncNow();
    await b.engine.start();
    expect(await b.read(A)).toContain("second");
    expect(await files(a)).toHaveLength(1);
  });

  test("deleted during the download of a newer remote edit: R4 as for any pending delete", async () => {
    const { a } = await remoteAhead(PNG);
    const net = a.hold("getMedia");
    const sync = a.engine.syncNow();
    await net.reached;
    await now(a.engine.userLibrary().remove(A));
    net.go();
    await sync;
    expect(await a.read(A)).toContain("remote edit");
    expect((await a.storage.list(`media/${A}`)).length).toBe(1);
    expect(a.events).toContainEqual({ kind: "edit-kept", uid: A });
  });

  test("a save that drops an image the incoming revision still uses does not leave it missing", async () => {
    const server = makeLibrary();
    const a = slowDevice(server);
    const b = device(server);
    await a.write(A, "T", "base", PNG);
    await a.engine.syncNow();
    await b.engine.start();
    const extra = Uint8Array.from([...PNG, 0]);
    const shared = `${(await sha(PNG)).slice(0, 24)}.png`;
    const fresh = `${(await sha(extra)).slice(0, 24)}.png`;
    await b.storage.writeBytesAtomic(`media/${A}/${fresh}`, extra);
    await b.write(A, "T", `remote edit [[img:${shared}|m]] [[img:${fresh}|m]]`);
    await b.engine.syncNow();
    const net = a.hold("getMedia"); // the first image is already here, only the second is fetched
    const sync = a.engine.syncNow();
    await net.reached;
    await now(a.write(A, "T", "no image"));
    net.go();
    await sync;
    expect(await a.read(A)).toContain("remote edit");
    expect((await a.storage.list(`media/${A}`)).toSorted()).toEqual([shared, fresh].toSorted());
    expect(holding(await files(a), "no image")).toBe(1);
  });

  test("a legacy image name is not rewritten under an editor opened as the push reads it", async () => {
    const a = device(makeLibrary());
    await a.storage.writeBytesAtomic(`media/${A}/old.png`, PNG);
    await a.write(A, "T", "legacy [[img:old.png|m]]");
    const read = a.storage.readText.bind(a.storage);
    let handle: ReturnType<typeof a.engine.openInEditor> | undefined;
    a.storage.readText = (path) => {
      // The push has read the file; the editor's registration takes the lock first.
      if (path === `quizzes/${A}.json`) handle ??= a.engine.openInEditor(A);
      return read(path);
    };
    await a.engine.syncNow();
    expect(await a.read(A)).toBe((await handle)?.text ?? "");
  });

  for (const remote of ["edit", "delete"] as const)
    test(`after a lost ack, a remote ${remote} parked by opening is applied on close`, async () => {
      const server = makeLibrary();
      const a = slowDevice(server);
      const b = device(server);
      await a.write(A, "T", "base");
      await a.engine.syncNow();
      a.faults.dropAck = 1;
      await a.write(A, "T", "mine");
      await a.engine.syncNow(); // rev 2 is stored, the ack is lost
      expect(a.engine.syncState.entries[A]?.baseRev).toBe(1);
      await b.engine.start();
      if (remote === "edit") await b.write(A, "T", "remote edit");
      else await b.engine.userLibrary().remove(A);
      await b.engine.syncNow(); // rev 3
      const net = a.hold(remote === "edit" ? "get" : "changes");
      const sync = a.engine.syncNow();
      await net.reached;
      const handle = await now(a.engine.openInEditor(A));
      net.go();
      await sync;
      expect(await a.read(A)).toBe(handle.text);
      expect(a.engine.remoteChanged(A)).toBe(true);
      await handle.release();
      await a.engine.syncNow();
      expect(await files(a)).toHaveLength(1);
      if (remote === "edit") {
        expect(await a.read(A)).toContain("remote edit");
        expect(a.engine.syncState.entries[A]?.baseRev).toBe(3);
        expect(a.events).toEqual([]);
      } else {
        // A delete erases the server's revisions, so nothing proves "mine" was stored: it is kept.
        expect(await a.read(A)).toBeNull();
        expect(holding(await files(a), "mine")).toBe(1);
        expect(a.events.map((e) => e.kind)).toEqual(["edit-kept"]);
      }
    });

  test("a push that meets a half-made duplicate waits for its image", async () => {
    const server = makeLibrary();
    const faults = { dropAck: 0, down: null, puts: 0, deletes: 0, mediaPuts: 0, mediaGets: 0 };
    // The account already stores this image; ask for its bytes anyway.
    const api: SyncApi = {
      ...libraryApi(server.lib, SUB, faults),
      missing: (names) => Promise.resolve({ ok: true, value: { missing: names } }),
    };
    const a = device(server, { api });
    await a.write(A, "T", "base", PNG);
    await a.engine.syncNow();
    const { promise: gate, resolve: go } = Promise.withResolvers<void>();
    const { promise: copying, resolve: reached } = Promise.withResolvers<void>();
    const { promise: looked, resolve: missed } = Promise.withResolvers<void>();
    const write = a.storage.writeBytesAtomic.bind(a.storage);
    a.storage.writeBytesAtomic = async (path, bytes) => {
      reached();
      await gate;
      await write(path, bytes);
    };
    const readBytes = a.storage.readBytes.bind(a.storage);
    a.storage.readBytes = async (path) => {
      const bytes = await readBytes(path);
      if (!bytes) missed();
      return bytes;
    };
    const copy = a.engine.userLibrary().duplicate(A);
    await copying;
    const sync = a.engine.syncNow();
    await now(looked);
    go();
    const id = await copy;
    await sync;
    expect(a.events.filter((e) => e.kind === "not-synced")).toEqual([]);
    expect(a.engine.syncState.entries[id]?.baseRev).toBe(1);
  });

  test("a failed fetch after closing keeps the waiting remote head for the next round", async () => {
    const server = makeLibrary();
    const a = device(server);
    const b = device(server);
    await a.write(A, "T", "base");
    await a.engine.syncNow();
    await b.engine.start();
    const handle = await a.engine.openInEditor(A);
    await b.write(A, "T", "remote edit");
    await b.engine.syncNow();
    await a.engine.syncNow();
    a.faults.down = "NETWORK";
    await handle.release();
    expect(a.engine.remoteChanged(A)).toBe(true);
    a.faults.down = null;
    await a.engine.syncNow();
    expect(await a.read(A)).toContain("remote edit");
  });
});
