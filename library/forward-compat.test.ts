import { describe, expect, test } from "bun:test";
import future from "../fixtures/schema3-future.json";
import { WRITER_CAPABILITIES } from "../src/contracts/quiz";
import { parseCapabilityHeader } from "../src/core/quiz";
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

const choice = (n: number): Record<string, unknown> => ({
  type: "choice",
  text: "q",
  options: ["a", "b", "c", "d", "e", "f"].slice(0, n),
  correct: 0,
});
const withQ = (q: Record<string, unknown>, title = "T"): Record<string, unknown> => ({
  schema: 2,
  title,
  version: "1",
  themes: [{ name: "A", questions: [q] }],
});
const lossy = withQ(choice(4), "Lossy"); // what a pre-variable-options client writes back

describe("content-derived capability guard (schema 2 stays schema 2)", () => {
  for (const [name, head] of [
    ["6 options", withQ(choice(6))],
    ["2 options", withQ(choice(2))],
    ["true/false", withQ({ type: "choice", text: "q", options: ["Да", "Нет"], correct: 1 })],
  ] as const) {
    test(`a 4-option rewrite of a schema 2 head with ${name} is capability_downgrade; keeping it is fine`, async () => {
      const server = makeLibrary();
      const g = val(
        await server.lib.changes(SUB, {
          since: 0,
          full: false,
          after: "",
          gen: "x",
        }),
      ).gen;
      val(await server.lib.put(SUB, uidOf(7), g, await body(head, 0)));
      const refused = await server.lib.put(SUB, uidOf(7), g, await body(lossy, 1));
      expect(!refused.ok && refused.code).toBe("QUIZ_INVALID");
      expect(!refused.ok && refused.detail).toBe("capability_downgrade");
      expect((await server.store.revisions(SUB, uidOf(7))).length).toBe(1);
      val(await server.lib.put(SUB, uidOf(7), g, await body({ ...head, title: "edit" }, 1)));
    });
  }

  test("4-option and text schema 2 docs are unaffected (byte-identical, writable)", async () => {
    const server = makeLibrary();
    const g = val(
      await server.lib.changes(SUB, {
        since: 0,
        full: false,
        after: "",
        gen: "x",
      }),
    ).gen;
    val(await server.lib.put(SUB, uidOf(8), g, await body(lossy, 0)));
    val(await server.lib.put(SUB, uidOf(8), g, await body(doc("plain"), 1)));
    val(await server.lib.put(SUB, uidOf(8), g, await body(withQ(choice(6)), 2))); // gaining a capability is fine
  });

  test("a stale baseRev loses the CAS (CONFLICT), the guard cannot be raced past", async () => {
    const server = makeLibrary();
    const g = val(
      await server.lib.changes(SUB, {
        since: 0,
        full: false,
        after: "",
        gen: "x",
      }),
    ).gen;
    val(await server.lib.put(SUB, uidOf(9), g, await body(lossy, 0)));
    val(await server.lib.put(SUB, uidOf(9), g, await body(withQ(choice(6), "six"), 1)));
    // a 4-option writer still on rev 1 (before the 6-option head): not the guard's code, the CAS answers
    const stale = await server.lib.put(SUB, uidOf(9), g, await body(withQ(choice(4), "x"), 1));
    expect(!stale.ok && stale.code).toBe("CONFLICT");
  });

  test("an old client engine overwriting a 6-option schema 2 head ends not-synced, no retry loop", async () => {
    const server = makeLibrary();
    const old = device(server);
    const g = val(
      await server.lib.changes(SUB, {
        since: 0,
        full: false,
        after: "",
        gen: "x",
      }),
    ).gen;
    val(await server.lib.put(SUB, uid(3), g, await body(withQ(choice(6)), 0)));
    await old.engine.start();
    await old.storage.writeTextAtomic(`quizzes/${uid(3)}.json`, JSON.stringify(lossy));
    await old.engine.syncNow();
    expect(old.events.some((e) => e.kind === "not-synced" && e.code === "QUIZ_INVALID")).toBe(true);
    expect((await server.store.revisions(SUB, uid(3))).length).toBe(1);
  });

  test("a writer that declares the capability may edit it away; one without or lacking it is refused", async () => {
    const server = makeLibrary();
    const g = val(
      await server.lib.changes(SUB, { since: 0, full: false, after: "", gen: "x" }),
    ).gen;
    val(await server.lib.put(SUB, uidOf(10), g, await body(withQ(choice(6)), 0)));
    const four = withQ(choice(4), "four");
    const put = async (rev: number, caps: string[]) =>
      server.lib.put(SUB, uidOf(10), g, await body(four, rev), new Set(caps));
    const none = await put(1, []);
    expect(!none.ok && none.detail).toBe("capability_downgrade");
    const lacking = await put(1, ["schema-3", "question-unsupported"]); // tokens this client does not declare
    expect(!lacking.ok && lacking.detail).toBe("capability_downgrade");
    val(await put(1, WRITER_CAPABILITIES as string[])); // new client: 6 -> 4 is a deliberate edit
  });

  test("declaring the full current header never lets a schema-2 write over a schema-3 head", async () => {
    const server = makeLibrary();
    const g = val(
      await server.lib.changes(SUB, { since: 0, full: false, after: "", gen: "x" }),
    ).gen;
    const all = new Set(WRITER_CAPABILITIES);
    val(await server.lib.put(SUB, uidOf(11), g, await body(future, 0))); // unsupported questions, no `requires`
    const refused = await server.lib.put(SUB, uidOf(11), g, await body(withQ(choice(4)), 1), all);
    expect(!refused.ok && refused.code).toBe("QUIZ_INVALID");
    expect(!refused.ok && refused.detail).toBe("schema_downgrade");
    const six = await server.lib.put(SUB, uidOf(11), g, await body(withQ(choice(6)), 1), all);
    expect(!six.ok && six.detail).toBe("schema_downgrade");
    expect((await server.store.revisions(SUB, uidOf(11))).length).toBe(1);
  });

  test("the header parser keeps known tokens only and shrugs off garbage", () => {
    expect([...parseCapabilityHeader(" options-variable, bogus ,schema-3")]).toEqual([
      "options-variable",
    ]);
    expect(parseCapabilityHeader("options-variable," + "x".repeat(300)).size).toBe(0);
    expect(parseCapabilityHeader(null).size).toBe(0);
    expect(parseCapabilityHeader(",,\u0000,__proto__,constructor").size).toBe(0);
  });
});
