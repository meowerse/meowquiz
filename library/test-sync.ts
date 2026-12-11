import type { Res, SyncApi } from "../src/contracts/library";
import { createBlankQuiz } from "../src/core/quiz";
import type { Quiz } from "../src/contracts/quiz";
import { MemoryStorage } from "../src/services/memory";
import { SyncEngine, type EngineOptions, type SyncEvent } from "../src/services/library-sync";
import type { Failure, Outcome, Library } from "./core";
import { STATUS } from "./protocol";
import { makeLibrary, SUB } from "./test-harness";

export const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
export const sha = async (b: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");

function res<T>(o: Outcome<T>): Res<T> {
  if (o.ok) return { ok: true, value: o.value };
  const f: Failure = o;
  return {
    ok: false,
    status: STATUS[f.code],
    code: f.code,
    ...(f.detail ? { detail: f.detail } : {}),
    ...(f.head ? { head: f.head } : {}),
    ...(f.recent ? { recent: f.recent } : {}),
    ...(f.missing ? { missing: f.missing } : {}),
  };
}

export interface Faults {
  /** Next N mutating calls reach the server, but the ack is lost (network error). */
  dropAck: number;
  /** Everything fails as the given code. */
  down: "NETWORK" | "SESSION_ENDED" | "ACCOUNT_GONE" | null;
  puts: number;
  deletes: number;
  mediaPuts: number;
  mediaGets: number;
}

/** The real server core behind the `SyncApi` surface: no HTTP, no BFF, same rules. */
export function libraryApi(lib: Library, sub: string, faults: Faults): SyncApi {
  const net = <T>(): Res<T> => ({ ok: false, status: 0, code: faults.down ?? "NETWORK" });
  const guard = async <T>(call: () => Promise<Outcome<T>>, mutating = false): Promise<Res<T>> => {
    if (faults.down === "SESSION_ENDED" || faults.down === "ACCOUNT_GONE")
      return { ok: false, status: STATUS[faults.down], code: faults.down };
    if (faults.down) return net();
    const r = res(await call());
    if (mutating && faults.dropAck > 0) {
      faults.dropAck -= 1;
      return net();
    }
    return r;
  };
  return {
    changes: (q) =>
      guard(() =>
        lib.changes(sub, {
          since: q.since ?? null,
          full: q.full ?? false,
          after: q.after ?? "",
          gen: q.gen,
        }),
      ),
    get: (uid, rev) => guard(() => lib.getQuiz(sub, uid, rev ?? null)),
    put: (uid, gen, body) => {
      faults.puts += 1;
      return guard(() => lib.put(sub, uid, gen, JSON.stringify(body)), true);
    },
    del: (uid, baseRev, gen) => {
      faults.deletes += 1;
      return guard(() => lib.remove(sub, uid, baseRev, gen), true);
    },
    restore: (uid, gen, body) => guard(() => lib.restore(sub, uid, gen, body), true),
    revisions: (uid) => guard(() => lib.revisions(sub, uid)),
    missing: (names) => guard(() => lib.mediaMissing(sub, names)),
    putMedia: (name, bytes, sha256) => {
      faults.mediaPuts += 1;
      return guard(() => lib.putMedia(sub, name, bytes, sha256));
    },
    getMedia: (name) => {
      faults.mediaGets += 1;
      return guard(async () => {
        const r = await lib.getMedia(sub, name);
        return r.ok ? { ok: true as const, value: r.value.bytes } : r;
      });
    },
  };
}

let counter = 0;
export const uid = (n: number): string => `q_${n.toString(16).padStart(32, "0")}`;

export function device(
  server: ReturnType<typeof makeLibrary>,
  over: Partial<EngineOptions> = {},
  sub = SUB,
) {
  const storage = over.storage ?? new MemoryStorage();
  const faults: Faults = {
    dropAck: 0,
    down: null,
    puts: 0,
    deletes: 0,
    mediaPuts: 0,
    mediaGets: 0,
  };
  const events: SyncEvent[] = [];
  counter += 1;
  let minted = counter * 1000;
  const engine = new SyncEngine({
    storage,
    api: libraryApi(server.lib, sub, faults),
    sub,
    now: () => server.clock.now,
    mintUid: () => uid((minted += 1)),
    random: () => 0.5,
    scheduler: { setTimeout: () => 0, clearTimeout: () => undefined },
    onEvent: (e) => events.push(e),
    ...over,
  });
  /** Edits/creates a quiz file at a known uid, as the UI would through the user library. */
  const write = async (
    id: string,
    title: string,
    text: string,
    image?: Uint8Array,
  ): Promise<Quiz> => {
    const quiz = createBlankQuiz(title);
    const theme = quiz.themes[0];
    if (!theme) throw new Error("theme");
    let body = text;
    if (image) {
      const name = `${(await sha(image)).slice(0, 24)}.png`;
      await storage.writeBytesAtomic(`media/${id}/${name}`, image);
      body += ` [[img:${name}|m]]`;
    }
    theme.questions[0] = { type: "text", text: body, answer: "a" };
    return (await engine.userLibrary().save(quiz, id)).quiz;
  };
  const read = async (id: string): Promise<string | null> => storage.readText(`quizzes/${id}.json`);
  return { storage, engine, faults, events, write, read };
}
