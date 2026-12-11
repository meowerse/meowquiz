import { describe, expect, test } from "bun:test";
import future from "../fixtures/schema3-future.json";
import { body, doc, makeLibrary, SUB, uidOf } from "./test-harness";
import { device, uid } from "./test-sync";

const val = <T>(r: { ok: true; value: T } | { ok: false; code: string }): T => {
  if (!r.ok) throw new Error(`unexpected ${r.code}`);
  return r.value;
};

async function seed(server: ReturnType<typeof makeLibrary>): Promise<void> {
  const g = val(await server.lib.changes(SUB, { since: 0, full: false, after: "", gen: "x" })).gen;
  val(await server.lib.put(SUB, uid(1), g, await body(future, 0)));
}

describe("downgrade guard", () => {
  test("a schema 3 commit is stored verbatim; a schema 2 commit over it is QUIZ_INVALID/schema_downgrade", async () => {
    const server = makeLibrary();
    const lib = server.lib;
    const g = val(await lib.changes(SUB, { since: 0, full: false, after: "", gen: "x" })).gen;
    val(await lib.put(SUB, uidOf(1), g, await body(future, 0)));
    expect(val(await lib.getQuiz(SUB, uidOf(1), null)).doc).toEqual(
      JSON.parse(JSON.stringify(future)),
    );
    const lossy = await lib.put(SUB, uidOf(1), g, await body(doc("Lossy"), 1));
    expect(lossy.ok).toBe(false);
    if (!lossy.ok) {
      expect(lossy.code).toBe("QUIZ_INVALID"); // existing code: old clients stop retrying
      expect(lossy.detail).toBe("schema_downgrade");
    }
    expect((await server.store.revisions(SUB, uidOf(1))).length).toBe(1);
    // schema 2 -> 3 and 3 -> 3 stay fine
    val(await lib.put(SUB, uidOf(2), g, await body(doc(), 0)));
    val(await lib.put(SUB, uidOf(2), g, await body(future, 1)));
    val(await lib.put(SUB, uidOf(2), g, await body({ ...future, title: "again" }, 2)));
  });

  test("a write that drops a declared capability is refused; keeping it is fine", async () => {
    const server = makeLibrary();
    const g = val(
      await server.lib.changes(SUB, { since: 0, full: false, after: "", gen: "x" }),
    ).gen;
    const declared = { ...future, requires: ["multi", "number"] };
    val(await server.lib.put(SUB, uidOf(5), g, await body(declared, 0)));
    const dropped = { ...future, requires: ["multi"] };
    const refused = await server.lib.put(SUB, uidOf(5), g, await body(dropped, 1));
    expect(!refused.ok && refused.code).toBe("QUIZ_INVALID");
    expect(!refused.ok && refused.detail).toBe("capability_downgrade");
    const none = await server.lib.put(SUB, uidOf(5), g, await body(future, 1));
    expect(!none.ok && none.detail).toBe("capability_downgrade");
    val(await server.lib.put(SUB, uidOf(5), g, await body({ ...declared, title: "t2" }, 1)));
    val(
      await server.lib.put(
        SUB,
        uidOf(5),
        g,
        await body({ ...declared, requires: ["multi", "number", "poll"] }, 2),
      ),
    );
  });

  test("an old client engine overwriting a schema 3 quiz ends not-synced, with no retry loop", async () => {
    const server = makeLibrary();
    const old = device(server);
    await seed(server);
    await old.engine.start();
    expect(JSON.parse((await old.read(uid(1))) ?? "null")).toEqual(
      JSON.parse(JSON.stringify(future)),
    );
    // the lossy save a pre-guard client would make
    await old.storage.writeTextAtomic(
      `quizzes/${uid(1)}.json`,
      JSON.stringify(doc("Lossy", "dropped")),
    );
    await old.engine.syncNow();
    expect(old.events.some((e) => e.kind === "not-synced" && e.code === "QUIZ_INVALID")).toBe(true);
    expect(old.engine.snapshot.status).not.toBe("offline");
    expect((await server.store.revisions(SUB, uid(1))).length).toBe(1);
  });

  test("this client never pushes a quiz it cannot represent", async () => {
    const server = makeLibrary();
    const b = device(server);
    await seed(server);
    await b.engine.start();
    const puts = b.faults.puts;
    await b.storage.writeTextAtomic(
      `quizzes/${uid(1)}.json`,
      JSON.stringify({ ...future, title: "edited elsewhere" }),
    );
    await b.engine.syncNow();
    expect(b.faults.puts).toBe(puts);
  });
});
