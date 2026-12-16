/**
 * Local storage/load evidence for Arena: compact accepted-answer rows and deterministic
 * statement/byte accounting. Uses bun:sqlite in memory; no network or hosted load.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ARENA_PROTOCOL } from "../src/contracts/arena-transport";
import { arenaDefaults } from "../src/core/arena";
import { parseSnapshot } from "../src/core/results";
import type { RoomCore, Sql, SqlValue } from "./room-core";
import { bunSql } from "./test-sql";
import { newToken, sha256Hex } from "./util";

class FakeSocket {
  tags: string[] = [];
  att: unknown = null;
  closed: number | null = null;
  sent = 0;
  sentBytes = 0;
  last = "";
  send(text: string): void {
    if (this.closed !== null) throw new Error("closed");
    this.sent += 1;
    this.sentBytes += Buffer.byteLength(text);
    this.last = text;
  }
  close(code: number): void {
    if (this.closed === null) this.closed = code;
  }
  serializeAttachment(value: unknown): void {
    this.att = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.att;
  }
}

type Meter = { statements: number; bytes: number };
const sqlBytes = (query: string, bindings: SqlValue[]): number =>
  Buffer.byteLength(query) +
  bindings.reduce<number>(
    (sum, value) =>
      sum +
      (typeof value === "string"
        ? Buffer.byteLength(value)
        : typeof value === "number"
          ? Buffer.byteLength(String(value))
          : 0),
    0,
  );

class FakeCtx {
  readonly db = new Database(":memory:");
  readonly meter: Meter = { statements: 0, bytes: 0 };
  readonly sockets: FakeSocket[] = [];
  alarm: number | null = null;
  readonly id = { toString: () => "arena-bench" };
  readonly storage: {
    sql: Sql;
    transactionSync: <T>(fn: () => T) => T;
    setAlarm: (at: number) => Promise<void>;
    getAlarm: () => Promise<number | null>;
  };
  constructor() {
    const base = bunSql(this.db);
    this.db.exec("CREATE TABLE IF NOT EXISTS devices(role TEXT)");
    const sql: Sql = {
      exec: (query, ...bindings) => {
        this.meter.statements += 1;
        this.meter.bytes += sqlBytes(query, bindings);
        return base.exec(query, ...bindings);
      },
    };
    this.storage = {
      sql,
      transactionSync: (fn) => this.db.transaction(fn)(),
      setAlarm: async (at) => void (this.alarm = at),
      getAlarm: async () => this.alarm,
    };
  }
  acceptWebSocket(ws: FakeSocket, tags: string[]): void {
    ws.tags = tags;
    this.sockets.push(ws);
  }
  getWebSockets(tag?: string): FakeSocket[] {
    return this.sockets.filter((ws) => ws.closed === null && (!tag || ws.tags.includes(tag)));
  }
}

// Same runtime globals as the Workers test harness; only pair creation is needed here.
Object.assign(globalThis, {
  WebSocketPair: class {
    0 = new FakeSocket();
    1 = new FakeSocket();
  },
});

const arenaSpec = "./arena-do";
const { ArenaRoom } = (await import(arenaSpec)) as {
  ArenaRoom: new (
    ctx: FakeCtx,
    hooks: {
      core: RoomCore;
      bind: (request: Request, id: string) => boolean;
      authorize: (ws: WebSocket, id: string) => Promise<boolean>;
      sendPriv: (sends: { ws: FakeSocket; deviceId: string; frame: string }[]) => Promise<void>;
      registry: (ops: unknown[]) => Promise<boolean>;
      destroy: () => Promise<void>;
    },
  ) => {
    create(request: Request): Promise<Response>;
    join(request: Request, viewer: boolean): Promise<Response>;
    upgrade(request: Request): Promise<Response>;
    message(ws: WebSocket, message: string, now: number): Promise<void>;
    exists(): boolean;
  };
};

const OWNER_DEVICE = "0123456789abcdef0123456789abcdef";
const ownerToken = newToken();

function makeQuiz(questions: number) {
  const themes = Array.from({ length: 10 }, (_theme, t) => ({
    name: "Theme " + t,
    questions: Array.from({ length: Math.max(1, questions / 10) }, (_question, q) => ({
      type: "choice" as const,
      text: `Question ${t}/${q}`,
      options: ["One", "Two"],
      correct: 0,
    })),
  }));
  return {
    schema: 2,
    title: "Arena benchmark",
    version: "1",
    themes,
  };
}

function setup(quizQuestions: number) {
  const ctx = new FakeCtx();
  const quiz = makeQuiz(quizQuestions);
  let live = false;
  const core = {
    isLive: () => live,
    status: () => "active" as const,
    isActive: () => true,
    authenticate: (token: string) =>
      token === ownerToken ? { role: "owner" as const, deviceId: OWNER_DEVICE } : null,
    ownerSub: () => "owner-sub",
    initArena: (_sub: string, _sref: string, _token: string, body: string) => {
      live = true;
      ctx.db.exec("CREATE TABLE IF NOT EXISTS room(quiz_json TEXT, quiz_rev TEXT)");
      ctx.db.prepare("INSERT INTO room(quiz_json,quiz_rev) VALUES(?,?)").run(body, sha256Hex(body));
      return OWNER_DEVICE;
    },
    arenaViewer: () => null,
  } as unknown as RoomCore;
  const hooks = {
    core,
    bind: () => true,
    authorize: async () => true,
    sendPriv: async (sends: { ws: FakeSocket; deviceId: string; frame: string }[]) => {
      for (const send of sends) send.ws.send(send.frame);
    },
    registry: async () => true,
    destroy: async () => {
      live = false;
    },
  };
  const arena = new ArenaRoom(ctx, hooks);
  const open = async (token: string, headers: Record<string, string> = {}) => {
    const before = ctx.sockets.length;
    const response = await arena.upgrade(
      new Request("https://room.internal/api/rooms/arena/id/ws", {
        headers: {
          upgrade: "websocket",
          "sec-websocket-protocol": `${ARENA_PROTOCOL}, tok.${token}`,
          ...headers,
        },
      }),
    );
    expect(response.status).toBe(101);
    const socket = ctx.sockets[before] as FakeSocket;
    return socket;
  };
  const command = async (ws: FakeSocket, now: number, frame: Record<string, unknown>) => {
    await arena.message(ws as unknown as WebSocket, JSON.stringify(frame), now);
  };
  return {
    ctx,
    arena,
    quiz,
    settings: {
      ...arenaDefaults("competition"),
      readMs: 0,
      timerDuration: 300,
      showLeaderboard: false,
    },
    open,
    command,
  };
}

type Summary = {
  players: number;
  questions: number;
  answers: number;
  acceptedStatements: number;
  baselineStatements: number;
  acceptedSqlBytes: number;
  baselineSqlBytes: number;
  minAnswerBytes: number;
  maxAnswerBytes: number;
  maxAnswerStatements: number;
  legacyFirstBytes: number;
  legacyLastBytes: number;
  burstWallMs: number;
  answerFrameBytes: number;
  ackBytes: number;
  pendingRowsAfterBurst: number;
  playersRows: number;
  qAnswerRows: number;
  dbBytesAfterBurst: number;
  snapshotWallMs: number;
  snapshotBytes: number;
  snapshotAnswers: number;
  pendingRowsAfterFinish: number;
  dbBytesAfterFinish: number;
};

async function runGame(players: number, questions = 100): Promise<Summary> {
  const stride = 20_000;
  const r = setup(questions);
  const created = await r.arena.create(
    new Request("https://room.internal/arena-create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-device-token": ownerToken,
        "x-room-sub": "owner-sub",
        "x-room-sref": "sref",
      },
      body: JSON.stringify({
        quiz: r.quiz,
        settings: r.settings,
        createKey: "a".repeat(22),
      }),
    }),
  );
  const createdBody = await created.text();
  expect(created.status, createdBody).toBe(201);
  const { code } = JSON.parse(createdBody) as { code: string };
  const tokens: string[] = [];
  for (let i = 0; i < players; i++) {
    const joined = await r.arena.join(
      new Request("https://room.internal/arena-join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code,
          key: ("k" + String(i).padStart(2, "0") + "a".repeat(19)).slice(0, 22),
        }),
      }),
      false,
    );
    expect(joined.status).toBe(200);
    tokens.push(((await joined.json()) as { token: string }).token);
  }
  const owner = await r.open(ownerToken);
  const playerSockets: FakeSocket[] = [];
  for (const token of tokens) playerSockets.push(await r.open(token));
  let revision = 0;
  await r.command(owner, 0, {
    t: "cmd",
    rev: revision,
    epoch: 1,
    command: { t: "arena_start", id: "start" },
  });
  revision++;
  const probe = r.arena as unknown as {
    round: { submissions(): [string, [number, number]][] } | null;
  };

  let acceptedStatements = 0;
  let baselineStatements = 0;
  let acceptedSqlBytes = 0;
  let baselineSqlBytes = 0;
  let minAnswerBytes = Infinity;
  let maxAnswerBytes = 0;
  let maxAnswerStatements = 0;
  let legacyFirstBytes = 0;
  let legacyLastBytes = 0;
  let answerFrameBytes = 0;
  let ackBytes = 0;
  let burstWallMs = 0;
  let pendingRowsAfterBurst = 0;
  let dbBytesAfterBurst = 0;
  let snapshotWallMs = 0;
  for (let n = 0; n < questions; n++) {
    const base = n * stride;
    const q = "q" + String(n).padStart(3, "0");
    const burstStart = n === 0 ? performance.now() : 0;
    for (let i = 0; i < players; i++) {
      const frame = JSON.stringify({ t: "answer", id: `${q}-${i}`, q, r: 0 });
      answerFrameBytes += Buffer.byteLength(frame);
      r.ctx.meter.statements = 0;
      r.ctx.meter.bytes = 0;
      const beforeSent = (playerSockets[i] as FakeSocket).sentBytes;
      await r.arena.message(playerSockets[i] as unknown as WebSocket, frame, base + i + 1);
      const stats = { ...r.ctx.meter };
      const ack = (playerSockets[i] as FakeSocket).sentBytes - beforeSent;
      ackBytes += ack;
      acceptedStatements += stats.statements;
      acceptedSqlBytes += stats.bytes;
      minAnswerBytes = Math.min(minAnswerBytes, stats.bytes);
      maxAnswerBytes = Math.max(maxAnswerBytes, stats.bytes);
      maxAnswerStatements = Math.max(maxAnswerStatements, stats.statements);
      const legacyJson = JSON.stringify(probe.round?.submissions() ?? []);
      const legacySize = Buffer.byteLength(legacyJson);
      if (i === 0) legacyFirstBytes = legacySize;
      if (i === players - 1) legacyLastBytes = legacySize;
      baselineStatements += 1;
      baselineSqlBytes += Buffer.byteLength("UPDATE q_answers SET pending=?,flush=?") + legacySize;
    }
    if (n === 0) {
      burstWallMs = performance.now() - burstStart;
      pendingRowsAfterBurst = (
        r.ctx.db.query("SELECT COUNT(*) AS n FROM q_pending").get() as { n: number }
      ).n;
      dbBytesAfterBurst = r.ctx.db.serialize().byteLength;
    }
    await r.command(owner, base + 100, {
      t: "cmd",
      rev: revision++,
      epoch: 1,
      command: { t: "arena_reveal", id: `reveal-${n}` },
    });
    const last = n === questions - 1;
    if (last) snapshotWallMs = performance.now();
    await r.command(owner, base + 200, {
      t: "cmd",
      rev: revision++,
      epoch: 1,
      command: { t: "arena_next", id: `next-${n}` },
    });
    if (last) snapshotWallMs = performance.now() - snapshotWallMs;
  }
  const result = r.ctx.db.query("SELECT json FROM results").get() as { json: string };
  const snapshot = parseSnapshot(result.json);
  const summary: Summary = {
    players,
    questions,
    answers: players * questions,
    acceptedStatements,
    baselineStatements,
    acceptedSqlBytes,
    baselineSqlBytes,
    minAnswerBytes,
    maxAnswerBytes,
    maxAnswerStatements,
    legacyFirstBytes,
    legacyLastBytes,
    burstWallMs,
    answerFrameBytes,
    ackBytes,
    pendingRowsAfterBurst,
    playersRows: players,
    qAnswerRows: (r.ctx.db.query("SELECT COUNT(*) AS n FROM q_answers").get() as { n: number }).n,
    dbBytesAfterBurst,
    snapshotWallMs,
    snapshotBytes: Buffer.byteLength(result.json),
    snapshotAnswers: Object.values(snapshot.answers).reduce(
      (sum, row) => sum + Object.keys(row).length,
      0,
    ),
    pendingRowsAfterFinish: (
      r.ctx.db.query("SELECT COUNT(*) AS n FROM q_pending").get() as { n: number }
    ).n,
    dbBytesAfterFinish: r.ctx.db.serialize().byteLength,
  };
  return summary;
}

test("accepted answers write O(1) compact rows instead of re-serializing growing pending JSON", async () => {
  const summaries = [];
  for (const players of [10, 25, 50]) summaries.push(await runGame(players));
  for (const s of summaries) {
    expect(s.snapshotAnswers).toBe(s.players * s.questions);
    expect(s.maxAnswerStatements).toBeLessThanOrEqual(2);
    expect(s.maxAnswerBytes - s.minAnswerBytes).toBeLessThan(128);
    expect(s.legacyLastBytes).toBeGreaterThan(s.legacyFirstBytes * 2);
    expect(s.baselineSqlBytes).toBeGreaterThan(s.acceptedSqlBytes);
    expect(s.pendingRowsAfterBurst).toBe(s.players);
  }
  for (const s of summaries) {
    // 5000 answers at 50 players: compact writes stay bounded while the old JSON grows per question.
    expect(s.pendingRowsAfterFinish).toBe(0);
    expect(s.snapshotBytes).toBeLessThanOrEqual(1_500_000);
    // oxlint-disable-next-line no-console -- records the local storage benchmark for the PR body
    console.log(JSON.stringify(s));
  }
});
