import { blockedOnline, textOnly } from "./text-only";
import type { Quiz } from "../contracts/quiz";
import { DATA_LAYOUT, type StorageAdapter } from "../contracts/storage";
import {
  isUid,
  MEDIA_NAME,
  type ChangesPage,
  type Head,
  type Res,
  type SyncApi,
  type SyncEntry,
  type SyncState,
} from "../contracts/library";
import { contentHash } from "../core/content-hash";
import {
  isReadOnly,
  parseQuiz,
  serializeQuiz,
  serializeQuizText,
  losslessQuiz,
} from "../core/quiz";
import { hasVideo, refsFromQuiz } from "../core/rich-text";
import { sha256Hex } from "./media";
import { accountKey } from "./scoped-storage";
import { editorDrafts } from "./editor-drafts";
import { QuizLibrary } from "./library";

/**
 * Cloud sync engine (spec 2.6). Pure over a scoped `StorageAdapter` + an injected `SyncApi`,
 * clock and scheduler. Runs only in the `meowquiz-host` lock holder. Local state is DERIVED
 * (dirty = hash(file) != baseHash, new = file without entry, pending delete = entry without
 * file); there is no op log. Every operation is serialised through one queue, which also gives
 * "the engine and the editor save never run in parallel for one uid" (R1).
 */
export type SyncStatus = "idle" | "syncing" | "offline" | "signin" | "gone" | "error";

export type SyncEvent =
  | { kind: "conflict-copy"; uid: string; copyUid: string }
  | { kind: "edit-kept"; uid: string; copyUid?: string }
  | { kind: "unlinked"; uid: string; reason: string }
  | { kind: "not-synced"; uid: string; code: string }
  | { kind: "gone" }
  | { kind: "signin" };

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface EngineOptions {
  /** The account space (a `scoped()` adapter). */
  storage: StorageAdapter;
  api: SyncApi;
  sub: string;
  now?: () => number;
  scheduler?: Scheduler;
  random?: () => number;
  /** Fresh uid for a quiz entering the cloud space. */
  mintUid?: () => string;
  onStatus?: (status: SyncStatus, pending: number) => void;
  onEvent?: (event: SyncEvent) => void;
  /** Root storage: where an import's local original is removed after its first push (move). */
  deviceStorage?: StorageAdapter;
}

export const newUid = (): string =>
  `q_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`;

const SYNC_FILE = "sync.json";
const DEBOUNCE_MS = 5000;
const quizPath = (uid: string): string => `${DATA_LAYOUT.quizzes}/${uid}.json`;
const mediaDir = (uid: string): string => `${DATA_LAYOUT.media}/${uid}`;

const emptyState = (sub: string): SyncState => ({
  v: 1,
  sub,
  gen: "",
  cursor: 0,
  entries: {},
  detached: {},
  moves: {},
});

class Paused extends Error {
  readonly status: SyncStatus;
  constructor(status: SyncStatus) {
    super(status);
    this.status = status;
  }
}
class Retry extends Error {
  readonly after: number | undefined;
  constructor(after?: number) {
    super("retry");
    this.after = after;
  }
}
/** Gen changed under us: run a full reset pull before any further push. */
class NeedReset extends Error {}

export interface Unsynced {
  /** Preserve the original spelling of non-canonical and unreadable files for sign-out recovery. */
  filename?: string;
  uid: string;
  kind: "dirty" | "new" | "delete" | "detached" | "invalid" | "draft";
}

export interface EditorHandle {
  readonly uid: string;
  /** The file text read INSIDE the file lock at registration: the editor builds its draft from it (C1). */
  readonly text: string | null;
  openHash: string | null;
  release(): Promise<void>;
}

export class SyncEngine {
  readonly library: QuizLibrary;
  private readonly o: Required<Pick<EngineOptions, "now" | "scheduler" | "random" | "mintUid">> &
    EngineOptions;
  private readonly drafts: Promise<ReturnType<typeof editorDrafts>>;
  private state: SyncState;
  /** Whole sync rounds, network included. Only this queue changes `state`. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Short sections that read, judge and write quiz files. Never held across the network. */
  private files: Promise<unknown> = Promise.resolve();
  private readonly open = new Map<string, EditorHandle>();
  private timer: unknown = null;
  private backoff = 0;
  /** Time of the last successful push: saves are pushed >= 10 s apart (spec 2.6). */
  private lastPush = -Infinity;
  private status: SyncStatus = "idle";
  private pending = 0;
  private notSynced = new Map<string, string>();
  private stopped = false;

  constructor(options: EngineOptions) {
    this.o = {
      now: () => Date.now(),
      scheduler: globalThis as unknown as Scheduler,
      random: Math.random,
      mintUid: newUid,
      ...options,
    };
    this.state = emptyState(options.sub);
    this.drafts = accountKey(options.sub).then(editorDrafts);
    // The engine's own library never triggers a push: its writes are remote or conflict results.
    this.library = new QuizLibrary(options.storage, {
      stableIds: true,
      mintId: this.o.mintUid,
      heldDraft: this.heldDraft,
    });
  }

  // Read at pruning time, including startup reconciliation before the editor has mounted.
  private readonly heldDraft = async (uid: string) => {
    const draft = (await this.drafts).read(uid);
    return draft?.mediaId === uid ? draft.quiz : null;
  };

  /** The library the UI uses: stable ids, saves schedule a push, writes take the file lock. */
  userLibrary(): QuizLibrary {
    const inner = this.unlockedLibrary();
    const library = this.unlockedLibrary();
    library.save = (...args) => this.local(() => inner.save(...args));
    library.remove = (id) => this.local(() => inner.remove(id));
    library.duplicate = (id) => this.local(() => inner.duplicate(id));
    return library;
  }

  private unlockedLibrary(): QuizLibrary {
    return new QuizLibrary(this.o.storage, {
      stableIds: true,
      mintId: this.o.mintUid,
      cloudWrite: true,
      heldDraft: this.heldDraft,
      onChange: () => this.schedulePush(),
    });
  }

  /** A late discovery response cannot write into a locked or removed space. */
  copyPublic(quiz: Quiz) {
    return this.run(async () => {
      if (this.stopped || this.status === "gone" || this.status === "signin")
        throw Error("session ended");
      return this.userLibrary().save(quiz);
    });
  }

  // ---- queue, status, state -----------------------------------------------------------------

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Takes the file lock. Not reentrant: `fn` must not call `local`, `userLibrary()` or the network. */
  private local<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.files.then(fn, fn);
    this.files = next.catch(() => undefined);
    return next;
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.o.onStatus?.(status, this.pending);
  }

  get snapshot(): { status: SyncStatus; pending: number; notSynced: Map<string, string> } {
    return { status: this.status, pending: this.pending, notSynced: this.notSynced };
  }

  get syncState(): SyncState {
    return this.state;
  }

  private async load(): Promise<void> {
    const text = await this.o.storage.readText(SYNC_FILE);
    if (text === null) return;
    try {
      const raw = JSON.parse(text) as Partial<SyncState>;
      if (raw.v === 1 && raw.sub === this.o.sub) this.state = { ...emptyState(this.o.sub), ...raw };
    } catch {
      // A corrupt sidecar only costs a full scan: files are re-adopted by hash (R3).
    }
  }

  /** Written AFTER the quiz file it describes; a crash in between is repaired by adoption (R3). */
  private async save(): Promise<void> {
    await this.o.storage.writeTextAtomic(SYNC_FILE, JSON.stringify(this.state));
  }

  private async fileHash(
    uid: string,
  ): Promise<{ hash: string; text: string; invalid?: boolean } | null> {
    const text = await this.o.storage.readText(quizPath(uid));
    if (text === null) return null;
    try {
      const raw: unknown = JSON.parse(text);
      if (losslessQuiz(raw)) return { hash: await contentHash(raw), text };
    } catch {
      // A damaged file is present, never a pending deletion.
    }
    return { hash: "", text, invalid: true };
  }

  /** Only the exact locally stored revision acknowledged by this account gets a saved badge. */
  isSavedRevision(uid: string): Promise<boolean> {
    return this.run(async () => {
      if (
        this.stopped ||
        !isUid(uid) ||
        this.state.detached[uid] !== undefined ||
        this.notSynced.has(uid)
      )
        return false;
      const entry = this.state.entries[uid];
      if (!entry || entry.remote || this.open.has(uid)) return false;
      const file = await this.fileHash(uid);
      return !!file && !file.invalid && file.hash === entry.baseHash;
    });
  }

  private async uids(): Promise<string[]> {
    const names = await this.o.storage.list(DATA_LAYOUT.quizzes);
    return names
      .filter((n) => n.endsWith(".json") && isUid(n.slice(0, -5)))
      .map((n) => n.slice(0, -5));
  }

  private fail<T>(r: Extract<Res<T>, { ok: false }>): never {
    if (r.code === "UNAUTHORIZED" || r.code === "SESSION_ENDED") throw new Paused("signin");
    if (r.code === "ACCOUNT_GONE") throw new Paused("gone");
    if (r.code === "GEN_MISMATCH") throw new NeedReset();
    throw new Retry(r.retryAfter);
  }

  private async need<T>(promise: Promise<Res<T>>): Promise<T> {
    const r = await promise;
    if (r.ok) return r.value;
    return this.fail(r);
  }

  // ---- lifecycle ---------------------------------------------------------------------------------

  /** Startup: load the sidecar, reconcile deferred remotes (R1), then sync. */
  start(): Promise<void> {
    this.stopped = false;
    return this.run(() => this.load()).then(() => this.syncNow());
  }

  /** Stops scheduling and resolves once the in-flight task has finished (nothing may write after a space is removed). */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) this.o.scheduler.clearTimeout(this.timer);
    this.timer = null;
    return this.queue.then(() => this.local(async () => undefined));
  }

  /** Debounced push after a local save (5 s). */
  schedulePush(): void {
    if (this.stopped) return;
    if (this.timer !== null) this.o.scheduler.clearTimeout(this.timer);
    const wait = Math.max(DEBOUNCE_MS, 10_000 - (this.o.now() - this.lastPush));
    this.timer = this.o.scheduler.setTimeout(() => {
      this.timer = null;
      void this.syncNow();
    }, wait);
  }

  /** Pull, push, then pull again if anything was pushed. Never throws: failures set the status. */
  syncNow(): Promise<void> {
    return this.run(async () => {
      if (this.status === "gone" || this.stopped) return;
      this.setStatus("syncing");
      try {
        await this.syncRound();
        this.backoff = 0;
        this.setStatus("idle");
      } catch (error) {
        await this.onFailure(error);
      }
    });
  }

  private async syncRound(): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      try {
        await this.pull();
        for (const uid of Object.keys(this.state.entries)) await this.reconcileDeferred(uid);
        const pushed = await this.push();
        if (pushed) await this.pull();
        return;
      } catch (error) {
        if (!(error instanceof NeedReset)) throw error;
        await this.fullScan("gen changed", true);
      }
    }
  }

  private async onFailure(error: unknown): Promise<void> {
    await this.countPending();
    if (error instanceof Paused) {
      this.setStatus(error.status);
      this.o.onEvent?.({ kind: error.status === "gone" ? "gone" : "signin" });
      return;
    }
    const retry = error instanceof Retry ? error : new Retry();
    this.backoff = Math.min(Math.max(this.backoff * 2, 2), 300);
    const jitter = 1 + (this.o.random() - 0.5) * 0.4;
    const wait = Math.max(retry.after ?? 0, this.backoff) * 1000 * jitter;
    this.setStatus(error instanceof Retry ? "offline" : "error");
    if (!this.stopped) {
      if (this.timer !== null) this.o.scheduler.clearTimeout(this.timer);
      this.timer = this.o.scheduler.setTimeout(() => {
        this.timer = null;
        void this.syncNow();
      }, wait);
    }
  }

  /** A saved file and its recovery draft can both be unique. Only files enter the push queue. */
  unsynced(): Promise<Unsynced[]> {
    return this.run(async () => {
      const changes = await this.unsyncedNow();
      for (const uid of (await this.drafts).ids()) changes.push({ uid, kind: "draft" });
      return changes;
    });
  }

  /**
   * Everything sign-out must not drop silently. `detached` files (unlinked after a reset or a
   * deleted remote) and `invalid` ones (corrupt, or not a uid file: the engine never pushes them)
   * count too: they exist only in this cache.
   */
  private async unsyncedNow(): Promise<Unsynced[]> {
    const out: Unsynced[] = [];
    const names = (await this.o.storage.list(DATA_LAYOUT.quizzes)).filter((n) =>
      n.toLowerCase().endsWith(".json"),
    );
    const files = new Set<string>();
    for (const name of names) {
      const uid = name.slice(0, -5);
      if (!isUid(uid) || !name.endsWith(".json")) {
        out.push({ uid, kind: "invalid", filename: name });
        continue;
      }
      files.add(uid);
      const f = await this.fileHash(uid);
      if (!f || f.invalid) out.push({ uid, kind: "invalid", filename: name });
      else if (this.state.detached[uid] !== undefined) out.push({ uid, kind: "detached" });
      else {
        const entry = this.state.entries[uid];
        if (!entry) out.push({ uid, kind: "new" });
        else if (f.hash !== entry.baseHash) out.push({ uid, kind: "dirty" });
      }
    }
    for (const uid of Object.keys(this.state.entries))
      if (!files.has(uid)) out.push({ uid, kind: "delete" });
    return out;
  }

  /** The status counter: only what a push could still deliver. */
  private async countPending(): Promise<void> {
    this.pending = (await this.unsyncedNow()).filter(
      (u) => u.kind === "dirty" || u.kind === "new" || u.kind === "delete",
    ).length;
  }

  // ---- editor interplay (R1, R2) -----------------------------------------------------------------

  /**
   * While a uid is open the engine never writes its file; remote heads wait in `entry.remote`.
   * Opening and closing take effect without the network; `release()` resolves only after a waiting
   * remote head was tried, so the UI must not await it.
   */
  openInEditor(uid: string): Promise<EditorHandle> {
    return this.local(async () => {
      const f = await this.fileHash(uid);
      const handle: EditorHandle = {
        uid,
        text: f?.text ?? null,
        openHash: f?.hash ?? null,
        release: async () => {
          await this.local(async () => {
            if (this.open.get(uid) === handle) this.open.delete(uid);
          });
          if (this.remoteChanged(uid) && !this.open.has(uid)) await this.syncNow();
          this.schedulePush();
        },
      };
      this.open.set(uid, handle);
      return handle;
    });
  }

  remoteChanged(uid: string): boolean {
    return this.state.entries[uid]?.remote !== undefined;
  }

  /**
   * R2: the editor's save in the cloud space. Re-reads the file hash first; when another writer
   * changed the file since the editor opened it, the draft becomes a NEW cloud quiz and the file
   * keeps the other writer's text.
   */
  editorSave(
    handle: EditorHandle | null,
    draft: Parameters<QuizLibrary["save"]>[0],
    previousId: string,
    draftMediaId = "",
  ): Promise<{
    id: string;
    quiz: Awaited<ReturnType<QuizLibrary["save"]>>["quiz"];
    conflicted: boolean;
  }> {
    return this.local(async () => {
      const lib = this.unlockedLibrary();
      if (previousId) {
        if (!handle || handle.uid !== previousId || this.open.get(previousId) !== handle)
          throw new Error("EDITOR_HANDLE_INVALID");
        const now = await this.fileHash(previousId);
        if (now?.invalid || (now?.hash ?? null) !== handle.openHash) {
          lib.assertWritable(draft);
          // Media first; never `draftMediaId`: that would delete the original's media folder.
          const copyUid = this.o.mintUid();
          for (const name of await this.o.storage.list(mediaDir(previousId))) {
            const bytes = await this.o.storage.readBytes(`${mediaDir(previousId)}/${name}`);
            if (bytes) await this.o.storage.writeBytesAtomic(`${mediaDir(copyUid)}/${name}`, bytes);
          }
          const saved = await lib.save(
            { ...draft, title: this.conflictTitle(draft.title) },
            copyUid,
          );
          return { id: saved.id, quiz: saved.quiz, conflicted: true };
        }
      }
      const saved = await lib.save(draft, previousId, previousId ? "" : draftMediaId);
      if (handle && handle.uid === saved.id)
        handle.openHash = (await this.fileHash(saved.id))?.hash ?? null;
      return { id: saved.id, quiz: saved.quiz, conflicted: false };
    });
  }

  private conflictTitle(title: string): string {
    const day = new Date(this.o.now()).toISOString().slice(0, 10);
    return `${title} (conflict ${day})`;
  }

  // ---- pull --------------------------------------------------------------------------------------

  private async pull(): Promise<void> {
    if (this.state.gen === "") return this.fullScan("first sync", false);
    let since = this.state.cursor;
    for (;;) {
      const page = await this.need(this.o.api.changes({ since, gen: this.state.gen }));
      if (page.gen === "") throw new Retry(); // never an authoritative answer (read-only or broken server)
      if (page.reset) return this.fullScan("reset", page.gen !== this.state.gen);
      for (const head of page.items) await this.applyHead(head);
      const last = page.items.at(-1);
      if (page.more && last) {
        since = last.seq;
        continue;
      }
      this.state.cursor = page.seq;
      this.state.gen = page.gen;
      await this.save();
      return;
    }
  }

  /** R5: collect EVERY page, then judge absent uids. The cursor is stored only after `more:false`. */
  private async fullScan(reason: string, genChanged: boolean): Promise<void> {
    const heads = new Map<string, Head>();
    let after = "";
    let first: ChangesPage | null = null;
    let page: ChangesPage;
    do {
      page = await this.need(this.o.api.changes({ full: true, after, gen: this.state.gen }));
      if (page.gen === "") throw new Retry(); // an empty gen is "try later", never an empty account
      first ??= page;
      for (const h of page.items) heads.set(h.uid, h);
      after = page.items.at(-1)?.uid ?? "";
    } while (page.more && after !== "");
    const changedGen = genChanged || (this.state.gen !== "" && this.state.gen !== first.gen);
    for (const uid of Object.keys(this.state.entries)) {
      const head = heads.get(uid) ?? null;
      if (await this.local(() => this.judgeLinked(uid, head, changedGen, reason)))
        await this.download(uid);
    }
    for (const head of heads.values()) {
      if (!this.state.entries[head.uid]) await this.applyHead(head);
    }
    this.state.cursor = first.seq;
    this.state.gen = first.gen;
    await this.save();
  }

  private detach(uid: string, reason: string): false {
    delete this.state.entries[uid];
    this.state.detached[uid] = reason;
    this.o.onEvent?.({ kind: "unlinked", uid, reason });
    return false;
  }

  /** Under the file lock. True: the head must be downloaded. */
  private async judgeLinked(
    uid: string,
    head: Head | null,
    genChanged: boolean,
    reason: string,
  ): Promise<boolean> {
    const entry = this.state.entries[uid];
    if (!entry) return false;
    const f = await this.fileHash(uid);
    if (f?.invalid) return this.detach(uid, "invalid local document");
    if (head && f && head.hash === f.hash) return this.link(uid, head); // R3
    const clean = f !== null && f.hash === entry.baseHash;
    if (head && !genChanged && clean && head.rev >= entry.baseRev) {
      if (head.rev <= entry.baseRev) return false;
      return !this.parked(uid, head);
    }
    if (!head && !genChanged && clean) {
      if (this.open.has(uid)) entry.remote = { rev: entry.baseRev, hash: "" }; // R1: deleted remotely, wait
      else await this.removeLocal(uid);
      return false;
    }
    return this.detach(uid, genChanged ? "gen changed" : reason);
  }

  private link(uid: string, head: { rev: number; hash: string | null }): false {
    this.state.entries[uid] = { baseRev: head.rev, baseHash: head.hash ?? "" };
    return false;
  }

  /**
   * R1: the editor owns an open file, so the remote head waits. Without a link, a base of rev 0
   * makes the next push a conflict that waits here too.
   */
  private parked(uid: string, head: { rev: number; hash: string | null }): boolean {
    if (!this.open.has(uid)) return false;
    const entry = (this.state.entries[uid] ??= { baseRev: 0, baseHash: "" });
    entry.remote = { rev: head.rev, hash: head.hash ?? "" };
    return true;
  }

  // ---- applying one remote head --------------------------------------------------------------------

  private async applyHead(head: Head): Promise<void> {
    if (await this.local(() => this.judgeHead(head))) await this.download(head.uid);
  }

  /** Under the file lock. True: the head must be downloaded (`settle` then judges the file again). */
  private async judgeHead(head: Head): Promise<boolean> {
    const uid = head.uid;
    const entry = this.state.entries[uid];
    if (head.deleted) {
      await this.applyTombstone(uid, head, entry);
      return false;
    }
    if (this.state.detached[uid] !== undefined) return false;
    if (entry && head.rev <= entry.baseRev) return false;
    const f = await this.fileHash(uid);
    if (f?.invalid) return this.detach(uid, "invalid local document");
    if (f && f.hash === head.hash) return this.link(uid, head); // R3: lost ack / crashed sidecar write
    if (entry && !f) return true; // R4: a pending local delete loses to a remote edit
    return !this.parked(uid, head);
  }

  /** Under the file lock. */
  private async applyTombstone(
    uid: string,
    head: Head,
    entry: SyncEntry | undefined,
  ): Promise<void> {
    if (!entry) return;
    const f = await this.fileHash(uid);
    if (f?.invalid) {
      this.detach(uid, "invalid local document");
      return;
    }
    if (!f) {
      delete this.state.entries[uid]; // we deleted it too
      return;
    }
    if (this.open.has(uid)) {
      entry.remote = { rev: head.rev, hash: "" };
      return;
    }
    if (f.hash === entry.baseHash) return this.removeLocal(uid);
    await this.editBeatsDelete(uid);
  }

  /** Tombstone + dirty local edit: keep the edit as a new uid, drop the old link. */
  private async editBeatsDelete(uid: string): Promise<void> {
    const copyUid = await this.cloneAs(uid);
    if (copyUid === null) return;
    await this.library.remove(uid);
    delete this.state.entries[uid];
    await this.save();
    this.o.onEvent?.({ kind: "edit-kept", uid, copyUid });
  }

  private async removeLocal(uid: string): Promise<void> {
    await this.library.remove(uid);
    delete this.state.entries[uid];
    await this.save();
  }

  /** Fetches the head doc + missing media without the file lock, then settles them under it. */
  private async download(uid: string): Promise<void> {
    const before = await this.fileHash(uid);
    const entry = this.state.entries[uid];
    // Our own earlier revision (a lost ack) is not a local edit.
    let own: string | undefined;
    if (entry && before && !before.invalid && before.hash !== entry.baseHash) {
      const r = await this.o.api.revisions(uid);
      if (r.ok) own = r.value.find((x) => x.hash === before.hash && x.rev > entry.baseRev)?.hash;
    }
    const got = await this.need(this.o.api.get(uid));
    const quiz = parseQuiz(got.doc, uid);
    const media = new Map<string, Uint8Array>();
    for (const name of refsFromQuiz(quiz)) {
      if (!MEDIA_NAME.test(name)) continue;
      if ((await this.o.storage.readBytes(`${mediaDir(uid)}/${name}`)) !== null) continue;
      media.set(name, await this.need(this.o.api.getMedia(name)));
    }
    const head = { rev: got.head.rev, hash: got.head.hash ?? (await contentHash(got.doc)) };
    if (!(await this.local(() => this.settle(uid, head, quiz, media, own))))
      return this.download(uid);
  }

  /**
   * Under the file lock. The user may have opened, saved or deleted the quiz while it was fetched,
   * so the file is judged again: open waits (R1), a local edit becomes a conflict copy.
   * False: a save meanwhile pruned an image this revision shares, so it must be fetched again.
   */
  private async settle(
    uid: string,
    head: { rev: number; hash: string },
    quiz: Quiz,
    media: Map<string, Uint8Array>,
    own: string | undefined,
  ): Promise<boolean> {
    const entry = this.state.entries[uid];
    const f = await this.fileHash(uid);
    let copyUid: string | null = null;
    let kept = false;
    if (f?.invalid) this.detach(uid, "invalid local document");
    else if (f && f.hash === head.hash) this.link(uid, head);
    else if (!this.parked(uid, head)) {
      const present = new Set([...media.keys(), ...(await this.o.storage.list(mediaDir(uid)))]);
      if (refsFromQuiz(quiz).some((name) => MEDIA_NAME.test(name) && !present.has(name)))
        return false;
      if (f && f.hash !== entry?.baseHash && f.hash !== own) {
        // The remote head wins the uid; the local text becomes a NEW cloud quiz.
        const local = await this.library.load(uid);
        if (local) copyUid = await this.cloneAs(uid, this.conflictTitle(local.title));
      }
      for (const [name, bytes] of media)
        await this.o.storage.writeBytesAtomic(`${mediaDir(uid)}/${name}`, bytes);
      await this.library.save(quiz, uid);
      kept = !f && !!entry?.baseRev; // R4
      this.link(uid, head);
    }
    await this.save();
    if (copyUid) this.o.onEvent?.({ kind: "conflict-copy", uid, copyUid });
    if (kept) this.o.onEvent?.({ kind: "edit-kept", uid });
    return true;
  }

  /** Copies a quiz (doc + media) to a fresh uid. Media first, so a failed copy never leaves a dangling doc. */
  private async cloneAs(uid: string, title?: string): Promise<string | null> {
    const local = await this.library.load(uid);
    if (!local) return null;
    const copyUid = this.o.mintUid();
    for (const name of await this.o.storage.list(mediaDir(uid))) {
      const bytes = await this.o.storage.readBytes(`${mediaDir(uid)}/${name}`);
      if (bytes) await this.o.storage.writeBytesAtomic(`${mediaDir(copyUid)}/${name}`, bytes);
    }
    return (await this.library.save(title ? { ...local, title } : local, copyUid)).id;
  }

  // ---- deferred remotes (R1) -------------------------------------------------------------------------

  /** The waiting head stays in `entry.remote` until it is applied, so a failed fetch is retried. */
  private async reconcileDeferred(uid: string): Promise<void> {
    if (!this.remoteChanged(uid)) return;
    const fetch = await this.local(async () => {
      const entry = this.state.entries[uid];
      const remote = entry?.remote;
      if (!entry || !remote || this.open.has(uid)) return false;
      const f = await this.fileHash(uid);
      if (f?.invalid) this.detach(uid, "invalid local document");
      else if (remote.hash === "") {
        if (!f || f.hash === entry.baseHash) await this.removeLocal(uid);
        else await this.editBeatsDelete(uid);
      } else if (f?.hash === remote.hash) this.link(uid, remote);
      else return true;
      await this.save();
      return false;
    });
    if (fetch) await this.download(uid);
  }

  // ---- push ----------------------------------------------------------------------------------------

  /** Returns true when at least one PUT/DELETE happened. */
  private async push(): Promise<boolean> {
    let pushed = false;
    const files = await this.uids();
    for (const uid of files) {
      if (this.state.detached[uid] !== undefined) continue;
      const entry = this.state.entries[uid];
      const f = await this.fileHash(uid);
      if (!f || f.invalid) continue;
      if (entry && f.hash === entry.baseHash) continue;
      if (await this.pushOne(uid, entry?.baseRev ?? 0, f)) pushed = true;
    }
    for (const uid of Object.keys(this.state.entries)) {
      // An open quiz may simply be unsaved; a waiting remote head is reconciled first.
      if (files.includes(uid) || this.open.has(uid) || this.remoteChanged(uid)) continue;
      if (await this.pushDelete(uid)) pushed = true;
    }
    await this.countPending();
    return pushed;
  }

  private async pushOne(
    uid: string,
    baseRev: number,
    f: { hash: string; text: string },
  ): Promise<boolean> {
    const doc = JSON.parse(f.text) as unknown;
    const quiz = parseQuiz(doc, uid);
    if (isReadOnly(quiz)) return false; // newer-format content: this client downloads it, never pushes it
    if (blockedOnline(doc)) return this.markNotSynced(uid, hasVideo(doc) ? "VIDEO" : "TEXT_ONLY");
    const names = refsFromQuiz(quiz);
    if (names.some((n) => !MEDIA_NAME.test(n))) {
      const fixed = await this.local(async () => {
        // Normalising writes the file: not while it is open (R1), nor over a newer save.
        if (this.open.has(uid) || !(await this.unchanged(uid, f.hash))) return "later";
        return this.normaliseMedia(uid, quiz.title, f.text, names);
      });
      if (fixed === "later") return false;
      if (!fixed) return this.markNotSynced(uid, "MEDIA_MISSING");
      return this.pushOne(uid, baseRev, fixed);
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const missing = textOnly ? [] : (await this.need(this.o.api.missing(names))).missing;
      for (const name of missing) {
        const read = () => this.o.storage.readBytes(`${mediaDir(uid)}/${name}`);
        // A duplicate writes its doc before its images: look again once it has let go of the lock.
        const bytes = (await read()) ?? (await this.local(read));
        if (!bytes)
          return (await this.unchanged(uid, f.hash)) && this.markNotSynced(uid, "MEDIA_MISSING");
        await this.need(this.o.api.putMedia(name, bytes, await sha256Hex(bytes)));
      }
      const r = await this.o.api.put(uid, this.state.gen, { baseRev, hash: f.hash, doc });
      if (r.ok) {
        this.notSynced.delete(uid);
        this.state.entries[uid] = { baseRev: r.value.head.rev, baseHash: f.hash };
        await this.afterCreate(uid, r.value.head.hash, f.hash);
        await this.save();
        this.lastPush = this.o.now();
        return true;
      }
      if (r.code === "MEDIA_MISSING") continue;
      if (r.code === "CONFLICT") return this.pushConflict(uid, baseRev, f.hash, r);
      if (
        r.code === "QUOTA" ||
        r.code === "TOO_LARGE" ||
        r.code === "QUIZ_INVALID" ||
        r.code === "HASH_MISMATCH"
      ) {
        return this.markNotSynced(uid, r.code);
      }
      return this.fail(r);
    }
    return this.markNotSynced(uid, "MEDIA_MISSING");
  }

  private async unchanged(uid: string, hash: string): Promise<boolean> {
    return (await this.fileHash(uid))?.hash === hash;
  }

  private markNotSynced(uid: string, code: string): false {
    this.notSynced.set(uid, code);
    this.o.onEvent?.({ kind: "not-synced", uid, code });
    return false;
  }

  private async pushConflict(
    uid: string,
    baseRev: number,
    hash: string,
    r: Extract<Res<unknown>, { ok: false }>,
  ): Promise<boolean> {
    const head = r.head;
    if (!head) return this.fail(r);
    if (!head.deleted && head.hash === hash) {
      this.link(uid, head); // R3: lost ack
      await this.save();
      return true;
    }
    const own = r.recent?.find((x) => x.hash === hash);
    if (own) {
      // Accepted earlier; the remote moved on. The cursor may be past that head already, so keep it.
      const remote = { rev: head.rev, hash: head.deleted ? "" : (head.hash ?? "") };
      this.state.entries[uid] = { baseRev: own.rev, baseHash: hash, remote };
      await this.save();
      return true;
    }
    const next = await this.local(async () => {
      if (this.open.has(uid)) {
        const entry = this.state.entries[uid];
        if (entry) entry.remote = { rev: head.rev, hash: head.deleted ? "" : (head.hash ?? "") };
        return "waits";
      }
      if (!head.deleted) return "download";
      if (baseRev === 0) {
        // Never synced and the uid is a tombstone: nothing to keep-as-copy against; stop retrying (I-5).
        this.detach(uid, "deleted remotely");
        await this.save();
      } else await this.editBeatsDelete(uid);
      return "done";
    });
    if (next === "download") await this.download(uid);
    return next !== "waits";
  }

  private async afterCreate(uid: string, acknowledged: string | null, sent: string): Promise<void> {
    const move = this.state.moves[uid];
    if (move === undefined || !this.o.deviceStorage) return;
    delete this.state.moves[uid];
    // Legacy move hashes were computed from runtime objects and may omit choice answers.
    if (!move.wire || acknowledged !== move.hash || sent !== move.hash) return;
    const lib = new QuizLibrary(this.o.deviceStorage);
    const now = await lib.loadLossless(move.id);
    // Edited on this device since the import was recorded: the original is the only copy of that edit.
    if (now && (await contentHash(serializeQuiz(now))) === move.hash) await lib.remove(move.id);
  }

  private async pushDelete(uid: string): Promise<boolean> {
    const entry = this.state.entries[uid];
    if (!entry || (await this.fileHash(uid))) return false;
    const r = await this.o.api.del(uid, entry.baseRev, this.state.gen);
    if (r.ok || r.code === "NOT_FOUND") {
      delete this.state.entries[uid];
      await this.save();
      return r.ok;
    }
    if (r.code === "CONFLICT" && r.head) {
      if (r.head.deleted) delete this.state.entries[uid];
      else await this.download(uid); // R4: edit beats delete
      await this.save();
      return true;
    }
    return this.fail(r);
  }

  /** Legacy file names -> content-addressed names, before the first push (F3). */
  private async normaliseMedia(
    uid: string,
    _title: string,
    text: string,
    names: string[],
  ): Promise<{ hash: string; text: string } | null> {
    let next = text;
    for (const name of names) {
      if (MEDIA_NAME.test(name)) continue;
      const bytes = await this.o.storage.readBytes(`${mediaDir(uid)}/${name}`);
      const ext = /\.(webp|png|jpe?g)$/i.exec(name)?.[1]?.toLowerCase();
      if (!bytes || !ext) return null;
      const fresh = `${(await sha256Hex(bytes)).slice(0, 24)}.${ext}`;
      await this.o.storage.writeBytesAtomic(`${mediaDir(uid)}/${fresh}`, bytes);
      next = next
        .replaceAll(`img:${name}|`, `img:${fresh}|`)
        .replaceAll(`img:${name}]`, `img:${fresh}]`);
    }
    const quiz = parseQuiz(JSON.parse(next), uid);
    const canonical = serializeQuizText(quiz);
    await this.o.storage.writeTextAtomic(quizPath(uid), canonical);
    return { hash: await contentHash(JSON.parse(canonical)), text: canonical };
  }

  /** Only offer publication from a closed file matching the acknowledged cloud revision. */
  cleanRevision(uid: string) {
    return this.run(async () => {
      const entry = this.state.entries[uid];
      if (!entry || this.state.detached[uid] !== undefined || this.open.has(uid)) return null;
      const file = await this.fileHash(uid);
      if (!file || file.hash !== entry.baseHash) return null;
      return {
        uid,
        rev: entry.baseRev,
        hash: entry.baseHash,
        title: parseQuiz(JSON.parse(file.text)).title,
      };
    });
  }

  /** Revision list of a cloud quiz (newest first). */
  history(
    uid: string,
  ): Promise<Res<{ rev: number; hash: string; bytes: number; createdAt: number }[]>> {
    return this.o.api.revisions(uid);
  }

  /** Forward commit of an old revision; the local file follows. Only for a clean, closed quiz. */
  restoreRevision(uid: string, rev: number): Promise<"ok" | "dirty" | "open" | "failed"> {
    return this.run(async () => {
      const entry = this.state.entries[uid];
      const f = await this.fileHash(uid);
      if (!entry || !f || f.invalid) return "failed";
      if (this.open.has(uid)) return "open";
      if (f.hash !== entry.baseHash) return "dirty";
      const r = await this.o.api.restore(uid, this.state.gen, { rev, baseRev: entry.baseRev });
      if (!r.ok) return "failed";
      await this.download(uid);
      return "ok";
    });
  }

  /** Records that `localId` (device space) moves into cloud quiz `uid` after the first push (import). */
  async recordMove(uid: string, localId: string, hash: string): Promise<void> {
    await this.run(async () => {
      this.state.moves[uid] = { id: localId, hash, wire: true };
      await this.save();
    });
  }
}
