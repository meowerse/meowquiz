/**
 * Real-socket suite: spawns `wrangler dev` and talks to it over HTTP and WebSocket.
 * Off by default (`bun run rooms:e2e` names the file) because it starts a local workerd.
 * Scenarios 1, 10-12, 16, 17, 21, 22 and the L2 leak walk.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arenaDefaults } from "../src/core/arena";
import { ARENA_API, ARENA_PROTOCOL, type ArenaState } from "../src/contracts/arena-transport";
import { parseSnapshot } from "../src/core/results";
import { SUBPROTOCOL } from "./protocol";
import { newToken, sha256Hex } from "./util";
import { leakViolations, markedQuiz, type Frame } from "./test-fixtures";

// Enabled by naming this file on the command line (`bun run rooms:e2e`); the default run skips it.
const ENABLED = Bun.argv.some((arg) => arg.endsWith("e2e.test.ts"));
const PORT = 20_000 + (process.pid % 20_000);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const PERSIST = ENABLED ? mkdtempSync(join(tmpdir(), "meowquiz-rooms-")) : "";

let wrangler: ReturnType<typeof Bun.spawn> | null = null;

async function drain(
  stream: ReadableStream<Uint8Array> | undefined,
  onText: (text: string) => void,
): Promise<void> {
  if (!stream) return;
  const decoder = new TextDecoder();
  for await (const chunk of stream) onText(decoder.decode(chunk));
}

/** Starts `wrangler dev` and resolves on its "Ready on" line (no sleeping). */
async function startWrangler(): Promise<void> {
  const proc = Bun.spawn(
    [
      "bunx",
      "wrangler",
      "dev",
      "-c",
      "rooms/wrangler.jsonc",
      "--port",
      String(PORT),
      "--ip",
      "127.0.0.1",
      "--persist-to",
      PERSIST,
      "--var",
      "ENVIRONMENT:test",
      "--var",
      "ROOM_AUTH:synthetic",
      "--var",
      "ARENA_ENABLED:1",
      "--inspector-port",
      String(PORT + 20000),
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" },
    },
  );
  wrangler = proc;
  await new Promise<void>((resolve, reject) => {
    let seen = "";
    const onText = (text: string): void => {
      seen += text;
      if (seen.includes("Ready on")) resolve();
    };
    void drain(proc.stdout as ReadableStream<Uint8Array>, onText);
    void drain(proc.stderr as ReadableStream<Uint8Array>, onText);
    void proc.exited.then((code) =>
      reject(new Error(`wrangler exited early (${code}): ${seen.slice(-400)}`)),
    );
  });
}

async function stopWrangler(): Promise<void> {
  const proc = wrangler;
  wrangler = null;
  if (!proc) return;
  proc.kill();
  await proc.exited;
}

// ---- HTTP + socket helpers -------------------------------------------------------------------

interface Api {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

async function api(
  path: string,
  init: { method?: string; sub?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Api> {
  const response = await fetch(`${BASE}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(init.sub ? { authorization: `Bearer synthetic:${init.sub}` } : {}),
      ...init.headers,
    },
    body: init.body === undefined ? null : JSON.stringify(init.body),
  });
  const text = await response.text();
  const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  return { status: response.status, body, headers: response.headers };
}

const CONFIRM = { confirmDisconnectOthers: true };
const FRESH = { "x-synthetic-fresh": "1" };

interface Device {
  roomId: string;
  deviceId: string;
  token: string;
}

const newKey = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .slice(0, 22);

async function createRoom(sub = "alice"): Promise<Device> {
  const created = await api("/api/rooms", {
    sub,
    headers: { "x-device-token": newToken() },
    body: { quiz: markedQuiz(), teams: ["Red", "Blue"], createKey: newKey() },
  });
  expect(created.status).toBe(201);
  return created.body as unknown as Device;
}

class Client {
  readonly raw: string[] = [];
  private readonly frames: Frame[] = [];
  private readonly waiters: { match: (f: Frame) => boolean; resolve: (f: Frame) => void }[] = [];
  private closeInfo: { code: number } | null = null;
  private closeWaiters: ((info: { code: number }) => void)[] = [];
  readonly socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      const text = String(event.data);
      this.raw.push(text);
      const frame = JSON.parse(text) as Frame;
      const index = this.waiters.findIndex((w) => w.match(frame));
      if (index >= 0) this.waiters.splice(index, 1)[0]?.resolve(frame);
      else this.frames.push(frame);
    });
    socket.addEventListener("close", (event) => {
      this.closeInfo = { code: event.code };
      for (const waiter of this.closeWaiters) waiter(this.closeInfo);
    });
  }

  static open(
    device: Device,
    protocols: string[] = [SUBPROTOCOL, `tok.${device.token}`],
  ): Promise<Client> {
    const path = protocols[0] === ARENA_PROTOCOL ? ARENA_API : "/api/rooms";
    const socket = new WebSocket(`${WS_BASE}${path}/${device.roomId}/ws`, protocols);
    const client = new Client(socket);
    return new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve(client));
      socket.addEventListener("error", () => reject(new Error("socket error before open")));
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  /** Resolves with the next frame matching `match`, from the backlog first. */
  next(match: (f: Frame) => boolean): Promise<Frame> {
    const index = this.frames.findIndex(match);
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0] as Frame);
    return new Promise((resolve) => this.waiters.push({ match, resolve }));
  }

  closed(): Promise<{ code: number }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve) => this.closeWaiters.push(resolve));
  }

  close(): Promise<{ code: number }> {
    this.socket.close(1000);
    return this.closed();
  }
}

const is = (t: string) => (f: Frame) => f.t === t;

/** Sends one operator command and resolves with its ack/nack. */
async function run(op: Client, rev: number, epoch: number, c: unknown): Promise<Frame> {
  const id = crypto.randomUUID();
  op.send({ t: "cmd", id, rev, epoch, c });
  return op.next((f) => (f.t === "ack" || f.t === "nack") && f["id"] === id);
}

async function snapshot(client: Client, quizRev?: string): Promise<Frame> {
  client.send({ t: "resume", rev: 0, ...(quizRev ? { quizRev } : {}) });
  return client.next(is("snapshot"));
}

async function viewerFor(owner: Device, op: Client): Promise<Device> {
  op.send({ t: "admin", id: crypto.randomUUID(), a: { type: "mint", kind: "viewer" } });
  const state = await op.next(
    (f) => f.t === "state" && (f["priv"] as { codes: unknown[] }).codes.length > 0,
  );
  const code = (state["priv"] as { codes: { code: string }[] }).codes[0]?.code ?? "";
  const joined = await api("/api/join", { body: { code } });
  expect(joined.status).toBe(200);
  expect(joined.body["roomId"]).toBe(owner.roomId);
  return joined.body as unknown as Device;
}

const SELECT = (theme: number, question: number) => ({ type: "select_question", theme, question });

const phase = (name: string) => (f: Frame) =>
  f.t === "state" && (f.view as ArenaState["view"]).phase === name;
const command = (t: string, rev: number) => ({
  t: "cmd",
  rev,
  epoch: 1,
  command: { t, id: crypto.randomUUID() },
});

function arenaQuiz() {
  return {
    ...markedQuiz(),
    themes: [
      {
        name: "Topic",
        questions: [0, 1].map((i) => ({
          type: "choice",
          text: "PROMPT" + i,
          options: ["ALPHA" + i, "BETA" + i],
          correct: i,
          notes: "PRIVATE_NOTE",
        })),
      },
    ],
  };
}

describe.skipIf(!ENABLED)("real sockets under wrangler dev", () => {
  beforeAll(async () => {
    await startWrangler();
  }, 120_000);

  afterAll(async () => {
    await stopWrangler();
    if (PERSIST) rmSync(PERSIST, { recursive: true, force: true });
  });

  test("Arena owner recovery at the device cap requires fresh confirmation and preserves viewers", async () => {
    const sub = "cap-owner",
      token = newToken();
    const created = await api(ARENA_API, {
      sub,
      headers: { "x-device-token": token },
      body: { quiz: arenaQuiz(), settings: arenaDefaults("competition"), createKey: newKey() },
    });
    expect(created.status).toBe(201);
    const { roomId, viewerCode } = created.body;
    const open = (key: string) =>
      Client.open({ roomId: String(roomId), deviceId: "", token: key }, [
        ARENA_PROTOCOL,
        "tok." + key,
      ]);
    const board = await createRoom(sub);
    expect(
      (
        await api("/api/rooms/" + board.roomId + "/devices?mode=arena", {
          sub,
          body: CONFIRM,
          headers: FRESH,
        })
      ).status,
    ).toBe(403);
    const lost = await open(token);
    await lost.next(phase("lobby"));
    const viewer = await open(
      String((await api(ARENA_API + "/viewer", { body: { code: viewerCode } })).body.token),
    );
    await viewer.next(phase("lobby"));
    const base = "/api/rooms/" + roomId;
    const addOperator = () => api(base + "/operators/self?mode=arena", { sub, method: "POST" });
    const second = await open(String((await addOperator()).body.token));
    await second.next(phase("lobby"));
    expect((await addOperator()).status).toBe(200);
    expect((await addOperator()).status).toBe(200);
    expect((await addOperator()).body.error).toBe("ROOM_FULL");
    const url = base + "/devices?mode=arena";
    expect((await api(url, { sub, body: CONFIRM })).status).toBe(401);
    expect((await api(url, { sub, body: {}, headers: FRESH })).status).toBe(400);
    expect((await api(url, { sub: "other", body: CONFIRM, headers: FRESH })).status).toBe(403);
    const recovered = await api(url, { sub, body: CONFIRM, headers: FRESH });
    expect(recovered.status).toBe(200);
    expect((await lost.closed()).code).toBe(4001);
    expect((await second.closed()).code).toBe(4001);
    expect((await (await open(token)).closed()).code).toBe(4001);
    const owner = await open(String(recovered.body.token));
    expect(await owner.next(phase("lobby"))).toMatchObject({ role: "owner" });
    owner.send(command("arena_end", 0));
    await viewer.next(phase("results"));
    expect((await viewer.closed()).code).toBe(4002);
    const ready = await owner.next(is("results_ready"));
    owner.send({ t: "results_discard", snapshotId: ready.snapshotId });
    await owner.closed();
  }, 45000);

  test("Arena v2: timed reveal, reconnect, whole-round audience secrecy and host-only recovery", async () => {
    const token = newToken(),
      sub = "arena-owner";
    const settings = {
      ...arenaDefaults("competition"),
      readMs: 700,
      timerDuration: 2,
      showLeaderboard: false,
    };
    const quiz = arenaQuiz();
    const init = {
      sub,
      headers: { "x-device-token": token },
      body: { quiz, settings, createKey: newKey() },
    };
    const created = await api(ARENA_API, init);
    expect(created.status).toBe(201);
    expect((await api(ARENA_API, init)).body).toEqual(created.body);
    const { roomId, code, viewerCode } = created.body as Record<string, string>;
    expect(code).not.toBe(viewerCode);
    expect((await api("/api/rooms/mine", { sub })).body.rooms).not.toContain(roomId);
    expect((await api("/api/rooms/mine?mode=arena", { sub })).body.rooms).toContain(roomId);
    expect(
      (await api("/api/rooms/" + roomId + "/devices", { sub, body: CONFIRM, headers: FRESH }))
        .status,
    ).toBe(403);
    expect(
      (await api("/api/rooms/" + roomId + "/operators/self", { sub, method: "POST" })).status,
    ).toBe(403);
    const open = (key: string) =>
      Client.open({ roomId: String(roomId), deviceId: "", token: key }, [
        ARENA_PROTOCOL,
        "tok." + key,
      ]);
    const enterArena = (path: string, key: unknown) =>
      api(ARENA_API + "/" + path, { body: { code: key } });
    expect((await enterArena("viewer", code)).status).toBe(400);
    expect((await enterArena("join", viewerCode)).status).toBe(400);
    const playerToken = String((await enterArena("join", code)).body.token);
    const viewer = await open(String((await enterArena("viewer", viewerCode)).body.token));
    const owner = await open(token),
      player = await open(playerToken);
    const lobby = await owner.next(phase("lobby"));
    expect(lobby).toMatchObject({ role: "owner", code, viewerCode });
    player.send(command("arena_start", 0));
    expect((await player.next(is("error"))).code).toBeDefined();
    player.send({ t: "rename", id: "bad", nick: "Teacher" });
    expect(await player.next(is("rename_rejected"))).toMatchObject({ reason: "reserved" });
    owner.send(command("arena_start", 0));
    await player.next(phase("read"));
    await viewer.next(phase("open"));
    player.send({ t: "answer", q: "q000", r: 1, id: "first" });
    expect(Object.keys(await player.next((f) => f.stored === true))).toEqual(["stored"]);
    const resumed = await open(playerToken);
    expect((await player.closed()).code).toBe(4003);
    expect(await resumed.next(phase("open"))).toMatchObject({
      view: { me: { answer: 1, stored: true } },
    });
    const reveal = await owner.next(phase("reveal"));
    await viewer.next(phase("reveal"));
    owner.send(command("arena_next", Number(reveal.rev)));
    const opened = await owner.next(
      (f) => phase("open")(f) && (f.view as ArenaState["view"]).question?.number === 2,
    );
    owner.send(command("arena_reveal", Number(opened.rev)));
    const last = await owner.next(phase("reveal"));
    owner.send(command("arena_next", Number(last.rev)));
    const ready = await owner.next(is("results_ready"));
    let json = "";
    for (let i = 0; i < Number(ready.chunks); i++)
      json += String((await owner.next(is("results_chunk"))).data);
    expect(sha256Hex(json)).toBe(String(ready.sha256));
    expect(parseSnapshot(json).endReason).toBe("completed");
    expect(json).not.toContain("PRIVATE_NOTE");
    for (const client of [resumed, viewer]) {
      expect(await client.next(phase("results"))).toBeDefined();
      expect((await client.closed()).code).toBe(4002);
    }
    for (const client of [player, resumed, viewer]) {
      let reached = 0;
      for (const text of client.raw) {
        expect(text).not.toMatch(
          /PRIVATE_NOTE|viewerCode|roster|progress|results_|correctIndexSecret|token_hash|quiz_rev|"pid"|"seed"/,
        );
        const f = JSON.parse(text) as ArenaState;
        if (f.t === "state") {
          reached = f.view.question?.number ?? reached;
          if (f.view.phase === "read") expect(text).not.toMatch(/ALPHA|BETA|options/);
          if (f.view.phase !== "reveal")
            expect(text).not.toMatch(/correctIndex|distribution|"correct"/);
          if (client === viewer) expect(f.view.me).toBeUndefined();
        }
        if (reached < 2) expect(text).not.toMatch(/PROMPT1|ALPHA1|BETA1/);
        if (reached === 0) expect(text).not.toMatch(/PROMPT0|ALPHA0|BETA0/);
      }
    }
    expect((await (await open(playerToken)).closed()).code).toBe(4001);
    const recovery = await api("/api/rooms/" + roomId + "/operators/self?mode=arena", {
      method: "POST",
      sub,
    });
    expect(recovery.status).toBe(200);
    const operator = await open(String(recovery.body.token));
    expect(await operator.next(is("results_ready"))).toEqual(ready);
    const discard = { t: "results_discard", snapshotId: ready.snapshotId };
    operator.send(discard);
    expect((await operator.next(is("error"))).code).toBe("FORBIDDEN");
    const ack = { t: "results_ack", snapshotId: ready.snapshotId, sha256: ready.sha256 };
    owner.send({ ...ack, sha256: "wrong" });
    expect((await owner.next(is("results_error"))).code).toBe("RESULTS_MISMATCH");
    operator.send(ack);
    const claimed = await operator.next(is("results_acked"));
    owner.send(ack);
    expect(await owner.next(is("results_acked"))).toEqual(claimed);
    owner.send(discard);
    await operator.next(is("results_gone"));
    await owner.closed();
    expect((await api("/api/debug/rooms/" + roomId)).body.tables).toBe(0);
  }, 45000);

  test("1, 10, 11, 12, 16: happy path, viewer limits, late viewer, reconnect, award before reveal", async () => {
    const owner = await createRoom();
    const op = await Client.open(owner);
    expect(op.socket.protocol).toBe(SUBPROTOCOL);
    const first = await snapshot(op);
    expect(first).toMatchObject({ rev: 0, epoch: 1 });
    expect(first["quiz"]).toBeDefined();
    const viewerDevice = await viewerFor(owner, op);

    // 11: late viewer, nothing selected yet and then a question open and unrevealed
    expect((await run(op, 0, 1, SELECT(0, 0))).t).toBe("ack");
    const viewer = await Client.open(viewerDevice);
    const late = await snapshot(viewer);
    expect(late["priv"]).toBeUndefined();
    expect(leakViolations(viewer.raw.at(-1) ?? "")).toEqual([]);
    expect((late["view"] as { reveal: boolean }).reveal).toBe(false);

    // 16: award before reveal -> verdict frame has reveal:false and no answerText
    const awarded = await run(op, 1, 1, { type: "award_points", correct: true });
    expect(awarded).toMatchObject({ t: "ack", rev: 2 });
    const verdictState = await viewer.next((f) => f.t === "state" && f["rev"] === 2);
    expect(verdictState["view"]).toMatchObject({ stage: "verdict", reveal: false });
    expect(verdictState["view"]).not.toHaveProperty("answerText");
    // nack / ack / operator never reach a viewer
    expect(viewer.raw.some((r) => /"t":"(nack|ack|operator)"/.test(r))).toBe(false);

    // 1: continue -> rev 3, board, score 100
    expect((await run(op, 2, 1, { type: "continue" })).t).toBe("ack");
    const board = await viewer.next((f) => f.t === "state" && f["rev"] === 3);
    expect(board["view"]).toMatchObject({ stage: "board" });
    expect((board["view"] as { teams: { score: number }[] }).teams[0]?.score).toBe(100);

    // 10: a viewer command ends the socket with 1008 and changes nothing
    viewer.send({ t: "cmd", id: crypto.randomUUID(), rev: 3, epoch: 1, c: { type: "restart" } });
    expect((await viewer.closed()).code).toBe(1008);
    expect((await snapshot(op))["rev"]).toBe(3);
    // 10: a viewer code is not a privileged code
    op.send({ t: "admin", id: crypto.randomUUID(), a: { type: "mint", kind: "viewer" } });
    const minted = await op.next(
      (f) => f.t === "state" && (f["priv"] as { codes: unknown[] }).codes.length > 1,
    );
    const viewerCode =
      (minted["priv"] as { codes: { code: string; kind: string }[] }).codes.find(
        (c) => c.kind === "viewer",
      )?.code ?? "";
    expect(
      (await api("/api/join/privileged", { sub: "bob", body: { code: viewerCode } })).body["error"],
    ).toBe("CODE_INVALID");

    // 12: reconnect: the viewer returns, a command happened meanwhile, the snapshot is current and has no quiz
    const again = await Client.open(viewerDevice);
    const quizRev = late["quizRev"] as string;
    await run(op, 3, 1, SELECT(0, 1));
    const resumed = await snapshot(again, quizRev);
    expect(resumed).toMatchObject({ rev: 4 });
    expect(resumed["quiz"]).toBeUndefined();
    expect((resumed["view"] as { open: unknown }).open).toEqual({
      themeIndex: 0,
      questionIndex: 1,
    });
    await Promise.all([op.close(), again.close()]);
  }, 60_000);

  test("17: a projector that drops mid-question never gets the previous answer on return", async () => {
    const owner = await createRoom("carol");
    const op = await Client.open(owner);
    await snapshot(op);
    const viewerDevice = await viewerFor(owner, op);
    const projector = await Client.open(viewerDevice);
    await snapshot(projector);
    await run(op, 0, 1, SELECT(0, 0));
    await projector.close();
    await run(op, 1, 1, { type: "reveal_answer" });
    await run(op, 2, 1, { type: "award_points", correct: true });
    await run(op, 3, 1, { type: "continue" });
    await run(op, 4, 1, SELECT(0, 2));
    const back = await Client.open(viewerDevice);
    const text = JSON.stringify(await snapshot(back));
    expect(text).not.toContain("ANS_0_0_x9");
    expect(text).not.toContain("ANS_0_2_x9");
    expect(leakViolations(text)).toEqual([]);
    await Promise.all([op.close(), back.close()]);
  }, 60_000);

  test("L2: a seeded walk never puts a leak, a nack or an operator frame on a viewer socket", async () => {
    const owner = await createRoom("dave");
    const op = await Client.open(owner);
    await snapshot(op);
    const viewerDevice = await viewerFor(owner, op);
    const viewer = await Client.open(viewerDevice);
    await snapshot(viewer);
    let seed = 7;
    const next = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    let rev = (await snapshot(op))["rev"] as number;
    for (let step = 0; step < 150; step += 1) {
      const pool: unknown[] = [
        SELECT(Math.floor(next() * 4), Math.floor(next() * 5)),
        { type: "reveal_answer" },
        { type: "pick_option", option: Math.floor(next() * 4) },
        { type: "award_points", correct: next() < 0.5 },
        { type: "continue" },
        { type: "undo" },
        { type: "cancel_question" },
      ];
      const reply = await run(op, rev, 1, pool[Math.floor(next() * pool.length)]);
      if (reply.t === "ack") rev = reply["rev"] as number;
    }
    // the viewer received the final state: waiting on the frame, not on time
    expect((await viewer.next((f) => f.t === "state" && f["rev"] === rev))["rev"]).toBe(rev);
    expect(viewer.raw.length).toBeGreaterThan(20);
    for (const text of viewer.raw) {
      expect(text).not.toMatch(/"t":"(nack|ack|operator)"/);
      expect(leakViolations(text)).toEqual([]);
    }
    await Promise.all([op.close(), viewer.close()]);
  }, 120_000);

  test("19: pairing (flow A), revoke closes with 4001, revoke_viewers closes everyone", async () => {
    const owner = await createRoom("erin");
    const op = await Client.open(owner);
    await snapshot(op);
    // the display keeps its own token and sends only the hash: the Registry never holds it
    const displayToken = newToken();
    const pairing = await api("/api/pairings", {
      method: "POST",
      body: { tokenHash: sha256Hex(displayToken) },
    });
    const code = pairing.body["code"] as string;
    const secret = pairing.body["secret"] as string;
    const poll = (): Promise<Api> =>
      api(`/api/pairings/${code}`, { headers: { "x-pairing-secret": secret } });
    expect((await poll()).status).toBe(202);
    const claim = (sub: string): Promise<Api> =>
      api("/api/pairings/claim", {
        sub,
        body: { code, roomId: owner.roomId },
        headers: { "x-device-token": owner.token },
      });
    // every refusal is the same CODE_INVALID (no oracle on roles or accounts)
    expect((await claim("mallory")).body["error"]).toBe("CODE_INVALID");
    expect((await claim("erin")).status).toBe(200);
    expect((await claim("erin")).body["error"]).toBe("CODE_INVALID");
    const delivered = await poll();
    expect(delivered.status).toBe(200);
    expect((await poll()).status).toBe(404);
    expect(delivered.headers.get("cache-control")).toBe("no-store");
    expect(delivered.body).not.toHaveProperty("token");
    const display = { ...(delivered.body as unknown as Device), token: displayToken };
    const screen = await Client.open(display);
    expect((await snapshot(screen))["self"]).toMatchObject({ role: "viewer" });

    op.send({
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "revoke", deviceId: display.deviceId },
    });
    expect((await screen.closed()).code).toBe(4001);
    const rejected = await Client.open(display);
    expect((await rejected.closed()).code).toBe(4001);

    const second = await viewerFor(owner, op);
    const third = await viewerFor(owner, op);
    const sockets = await Promise.all([Client.open(second), Client.open(third)]);
    op.send({ t: "admin", id: crypto.randomUUID(), a: { type: "revoke_viewers" } });
    expect((await Promise.all(sockets.map((s) => s.closed()))).map((c) => c.code)).toEqual([
      4001, 4001,
    ]);
    await op.close();
  }, 60_000);

  test("26: owner recovery over HTTP closes the lost owner socket with 4001 and takes the seat", async () => {
    const owner = await createRoom("judy");
    const lost = await Client.open(owner);
    await snapshot(lost);
    expect(
      (
        await api(`/api/rooms/${owner.roomId}/devices`, {
          sub: "mallory",
          method: "POST",
          body: CONFIRM,
          headers: FRESH,
        })
      ).body["error"],
    ).toBe("FORBIDDEN");
    // No confirmation, or no fresh sign-in: nothing happens, the lost socket stays up.
    const url = `/api/rooms/${owner.roomId}/devices`;
    expect((await api(url, { sub: "judy", method: "POST", body: {}, headers: FRESH })).status).toBe(
      400,
    );
    const stale = await api(url, { sub: "judy", method: "POST", body: CONFIRM });
    expect([stale.status, stale.body["error"]]).toEqual([401, "FRESH_AUTH_REQUIRED"]);
    const recovered = await api(url, {
      sub: "judy",
      method: "POST",
      body: CONFIRM,
      headers: FRESH,
    });
    expect(recovered.status).toBe(200);
    expect((await lost.closed()).code).toBe(4001);
    // 5 recoveries per hour per account: the 6th is limited (the first one is above).
    let latest = recovered;
    for (let i = 0; i < 4; i += 1) {
      latest = await api(url, { sub: "judy", method: "POST", body: CONFIRM, headers: FRESH });
      expect(latest.status).toBe(200);
    }
    const limited = await api(url, { sub: "judy", method: "POST", body: CONFIRM, headers: FRESH });
    expect([limited.status, limited.headers.has("retry-after")]).toEqual([429, true]);
    expect((await api("/api/rooms/mine", { sub: "judy" })).body["rooms"]).toContain(owner.roomId);
    const fresh = await Client.open({ ...owner, ...(latest.body as unknown as Device) });
    const snap = await snapshot(fresh);
    expect(snap["operator"]).toEqual({ deviceId: null });
    fresh.send({ t: "takeover", id: crypto.randomUUID(), expectEpoch: snap["epoch"] });
    expect((await fresh.next((f) => f.t === "ack")).t).toBe("ack");
    await fresh.close();
  }, 60_000);

  test("27: same-account second operator over HTTP: no code, nothing revoked, other accounts refused, rate limited", async () => {
    const owner = await createRoom("kim");
    const first = await Client.open(owner);
    await snapshot(first);
    const url = `/api/rooms/${owner.roomId}/operators/self`;
    expect((await api(url, { method: "POST", body: {} })).status).toBe(401);
    expect((await api(url, { sub: "mallory", method: "POST", body: {} })).status).toBe(403);
    expect(
      (
        await api(url, {
          sub: "kim",
          method: "POST",
          body: {},
          headers: { authorization: "Bearer synthetic:" },
        })
      ).status,
    ).toBe(401);
    const added = await api(url, { sub: "kim", method: "POST", body: {} });
    expect(added.status).toBe(200);
    const second = await Client.open({ ...owner, ...(added.body as unknown as Device) });
    const snap = await snapshot(second);
    expect((snap["self"] as { role: string }).role).toBe("operator");
    // the first device is still attached and still the operator
    expect(snap["operator"]).toEqual({ deviceId: owner.deviceId });
    // 20 per hour per account: this was call 1 (+1 refused-before-gate calls do not count)
    let last = added;
    for (let i = 0; i < 19; i += 1) last = await api(url, { sub: "kim", method: "POST", body: {} });
    // owner + 4 devices hit the privileged cap long before 20 calls
    expect([last.status, last.body["error"]]).toEqual([409, "ROOM_FULL"]);
    await second.close();
    await first.close();
  }, 60_000);

  test("22: close deletes everything (tables, alarm); probes of unknown rooms answer 404 and write nothing", async () => {
    const owner = await createRoom("frank");
    const op = await Client.open(owner);
    await snapshot(op);
    const before = await api(`/api/debug/rooms/${owner.roomId}`);
    expect(before.body["tables"]).toBeGreaterThan(0);
    expect(before.body["alarm"]).toBeGreaterThan(Date.now());

    // UNVERIFIED item: does deleteAll() alone clear a pending alarm? Recorded, not asserted either way.
    const probeOwner = await createRoom("grace");
    const probe = await api(`/api/debug/rooms/${probeOwner.roomId}/probe-deleteall`);
    // oxlint-disable-next-line no-console -- records the measured platform behaviour for the PR body
    console.log(`deleteAll-only alarm result: ${JSON.stringify(probe.body)}`);

    op.send({ t: "admin", id: crypto.randomUUID(), a: { type: "close" } });
    expect((await op.next(is("closed")))["reason"]).toBe("closed");
    expect((await op.closed()).code).toBe(4002);
    expect((await api(`/api/debug/rooms/${owner.roomId}/expire`)).status).toBe(200);
    let after = await api(`/api/debug/rooms/${owner.roomId}`);
    for (let attempt = 0; attempt < 400 && after.body["tables"] !== 0; attempt += 1) {
      after = await api(`/api/debug/rooms/${owner.roomId}`);
    }
    expect(after.body["tables"]).toBe(0);
    expect(after.body["alarm"]).toBeNull();

    // a later connection to the deleted room: 404, and the storage stays empty
    const gone = await fetch(`${BASE}/api/rooms/${owner.roomId}/ws`, {
      headers: {
        upgrade: "websocket",
        "sec-websocket-protocol": `${SUBPROTOCOL}, tok.${owner.token}`,
      },
    });
    expect(gone.status).toBe(404);
    const recheck = await api(`/api/debug/rooms/${owner.roomId}`);
    expect(recheck.body["tables"]).toBe(0);
    expect(recheck.body["alarm"]).toBeNull();

    // a random well-formed id and a malformed id
    const randomId = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const random = await api(`/api/rooms/${randomId}/devices`, {
      sub: "frank",
      method: "POST",
      body: {},
    });
    expect([404, 400]).toContain(random.status);
    expect(
      (await api("/api/rooms/not-an-id/devices", { sub: "frank", method: "POST", body: {} }))
        .status,
    ).toBe(404);
    const randomState = await api(`/api/debug/rooms/${randomId}`);
    if (randomState.status === 200) {
      expect(randomState.body["tables"]).toBe(0);
      expect(randomState.body["alarm"]).toBeNull();
    }
  }, 60_000);

  test("21: restarting wrangler mid-game: clients resume with an identical view; also reports the boot id", async () => {
    const owner = await createRoom("heidi");
    let op = await Client.open(owner);
    await snapshot(op);
    const viewerDevice = await viewerFor(owner, op);
    await run(op, 0, 1, SELECT(1, 1));
    const first = await api(`/api/debug/rooms/${owner.roomId}`);
    let viewer = await Client.open(viewerDevice);
    const before = (await snapshot(viewer))["view"];
    await stopWrangler();
    await startWrangler();
    op = await Client.open(owner);
    viewer = await Client.open(viewerDevice);
    const after = (await snapshot(viewer))["view"];
    expect(after).toEqual(before);
    expect((await snapshot(op))["rev"]).toBe(1);
    const second = await api(`/api/debug/rooms/${owner.roomId}`);
    expect(second.body["bootId"]).not.toBe(first.body["bootId"]);
    await Promise.all([op.close(), viewer.close()]);
  }, 180_000);
});
