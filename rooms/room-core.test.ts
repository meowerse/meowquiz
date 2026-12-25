import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { arenaCreateSchema } from "./arena-protocol";
import { LIMITS, rebaseDeadline } from "./protocol";
import { RoomCore, type Sql } from "./room-core";
import {
  cmdFrame,
  createHarness,
  drive,
  first,
  markedQuiz,
  mint,
  position,
  sendFrame,
  viewer,
  type Harness,
} from "./test-fixtures";
import { bunSql, FakePresence, testEnv } from "./test-sql";
import { newToken, sha256Hex } from "./util";

const SELECT: unknown = { type: "select_question", theme: 0, question: 0 };
const REVEAL: unknown = { type: "reveal_answer" };
const AWARD: unknown = { type: "award_points", correct: true };

function view(core: RoomCore): Record<string, unknown> {
  return (JSON.parse(core.viewerState()) as { view: Record<string, unknown> }).view;
}

/** A second live owner device, inserted directly (recovery would revoke the first one). */
function ownerTwo(h: Harness): { deviceId: string; token: string } {
  const token = newToken();
  const deviceId = crypto.randomUUID();
  h.db
    .query(
      "INSERT INTO devices(device_id,role,sub,label,token_hash,created_at,sref) VALUES(?,?,?,?,?,?,?)",
    )
    .run(deviceId, "owner", "owner-sub", "Хост 2", sha256Hex(token), h.clock.now, "s");
  return { deviceId, token };
}

function coHost(h: Harness): { deviceId: string; token: string } {
  const redeemed = h.core.redeemPrivileged(mint(h, "privileged"), "guest-sub");
  if (!redeemed.ok) throw new Error(redeemed.code);
  return redeemed;
}

/** A fresh room created with `seed` (and the default two teams). */
function createSeeded(seed: unknown) {
  const core = new RoomCore(
    testEnv(new Database(":memory:"), { now: 1_000_000 }, new FakePresence()),
  );
  return core.createRoom(JSON.stringify({ quiz: markedQuiz(), teams: ["A", "B"], seed }), "s");
}

describe("scenario 1 happy path", () => {
  test("create, select, reveal, award, continue: revision 0 to 4", () => {
    const h = createHarness();
    expect(position(h)).toEqual({ rev: 0, epoch: 1 });
    for (const c of [SELECT, REVEAL, AWARD, { type: "continue" }]) {
      expect(drive(h, c).t).toBe("ack");
    }
    expect(position(h).rev).toBe(4);
    const v = view(h.core);
    expect(v["stage"]).toBe("board");
    expect((v["teams"] as { score: number }[])[0]?.score).toBe(100);
  });
});

describe("idempotency and revision CAS (scenarios 2-5, 8)", () => {
  test("2: a resent command replays with the original rev and does not broadcast", () => {
    const h = createHarness();
    drive(h, SELECT);
    const frame = cmdFrame(1, 1, AWARD, "00000000-0000-4000-8000-000000000001");
    const a = sendFrame(h.core, h.owner.deviceId, frame);
    const b = sendFrame(h.core, h.owner.deviceId, frame);
    expect(first(a)).toMatchObject({ t: "ack", rev: 2, replay: false });
    expect(a.broadcast).toBe("game");
    expect(first(b)).toMatchObject({ t: "ack", rev: 2, replay: true });
    expect(b.broadcast).toBeUndefined();
    expect((view(h.core)["teams"] as { score: number }[])[0]?.score).toBe(100);
  });

  test("3: the same id with a different payload is ID_REUSED and changes nothing", () => {
    const h = createHarness();
    const id = "00000000-0000-4000-8000-000000000002";
    sendFrame(h.core, h.owner.deviceId, cmdFrame(0, 1, SELECT, id));
    const before = h.core.viewerState();
    const reused = first(sendFrame(h.core, h.owner.deviceId, cmdFrame(1, 1, REVEAL, id)));
    expect(reused).toMatchObject({ t: "nack", code: "ID_REUSED" });
    expect(h.core.viewerState()).toBe(before);
  });

  test("4: a stale revision is REVISION_CONFLICT with the current rev", () => {
    const h = createHarness();
    drive(h, SELECT);
    drive(h, REVEAL);
    const nack = first(sendFrame(h.core, h.owner.deviceId, cmdFrame(1, 1, AWARD)));
    expect(nack).toMatchObject({ t: "nack", code: "REVISION_CONFLICT", rev: 2 });
    expect(position(h).rev).toBe(2);
  });

  test("5: a pipelined outbox acks in order; an invalid middle command poisons the rest", () => {
    const h = createHarness();
    const chain = [SELECT, REVEAL, AWARD].map((c, i) => cmdFrame(i, 1, c));
    expect(chain.map((f) => first(sendFrame(h.core, h.owner.deviceId, f)).t)).toEqual([
      "ack",
      "ack",
      "ack",
    ]);

    const g = createHarness();
    const mixed = [SELECT, { type: "continue" }, REVEAL].map((c, i) => cmdFrame(i, 1, c));
    const codes = mixed.map((f) => first(sendFrame(g.core, g.owner.deviceId, f)));
    expect(codes[0]?.t).toBe("ack");
    expect(codes[1]).toMatchObject({ code: "INVALID_TRANSITION" });
    // the invalid command did not bump the revision, so the third (rev 2) conflicts
    expect(codes[2]).toMatchObject({ code: "REVISION_CONFLICT", rev: 1 });
    expect(position(g).rev).toBe(1);
  });

  test("8: a double tap (two ids, same rev) scores once", () => {
    const h = createHarness();
    drive(h, SELECT);
    const one = first(sendFrame(h.core, h.owner.deviceId, cmdFrame(1, 1, AWARD)));
    const two = first(sendFrame(h.core, h.owner.deviceId, cmdFrame(1, 1, AWARD)));
    expect([one.t, two.code]).toEqual(["ack", "REVISION_CONFLICT"]);
    expect((view(h.core)["teams"] as { score: number }[])[0]?.score).toBe(100);
  });
});

describe("operator epoch (scenarios 6, 7, 9, 15, 26, 27)", () => {
  test("6: two owners racing a takeover: exactly one ack, the other STALE_EPOCH", () => {
    const h = createHarness();
    const b = ownerTwo(h);
    const release = sendFrame(h.core, h.owner.deviceId, {
      t: "release",
      id: crypto.randomUUID(),
      epoch: 1,
    });
    expect(first(release).t).toBe("ack");
    expect(position(h).epoch).toBe(2);
    const a = first(
      sendFrame(h.core, b.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 2 }),
    );
    const c = first(
      sendFrame(h.core, h.owner.deviceId, {
        t: "takeover",
        id: crypto.randomUUID(),
        expectEpoch: 2,
      }),
    );
    expect(a.t).toBe("ack");
    expect(c).toMatchObject({ code: "STALE_EPOCH" });
    expect(position(h).epoch).toBe(3);
  });

  test("7: after a takeover the old operator's queued command is STALE_EPOCH and nothing moved", () => {
    const h = createHarness();
    const b = ownerTwo(h);
    drive(h, SELECT);
    const before = position(h);
    sendFrame(h.core, b.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 1 });
    expect(position(h)).toEqual({ rev: before.rev, epoch: 2 });
    const stale = first(sendFrame(h.core, h.owner.deviceId, cmdFrame(before.rev, 1, AWARD)));
    expect(stale).toMatchObject({ code: "STALE_EPOCH" });
    expect((view(h.core)["teams"] as { score: number }[])[0]?.score).toBe(0);
  });

  test("9: a co-host may take over only after the lease expired", () => {
    const h = createHarness();
    const co = coHost(h);
    h.presence.touch(h.owner.deviceId, h.clock.now);
    const take = (): ReturnType<typeof first> =>
      first(
        sendFrame(h.core, co.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 1 }),
      );
    expect(take()).toMatchObject({ code: "FORBIDDEN" });
    h.clock.now += LIMITS.leaseMs - 1;
    expect(take()).toMatchObject({ code: "FORBIDDEN" });
    h.clock.now += 1;
    expect(take().t).toBe("ack");
    expect(position(h).epoch).toBe(2);
  });

  test("15: the lease and the deadline use server time, not the client's clock", () => {
    const h = createHarness();
    const co = coHost(h);
    const skew = 10 * 60_000;
    const pong = first(
      sendFrame(h.core, h.owner.deviceId, { t: "ping", clientNow: h.clock.now + skew }),
    );
    expect(pong).toMatchObject({
      t: "pong",
      serverNow: h.clock.now,
      clientNow: h.clock.now + skew,
    });
    // a ping renews the lease at server time, so a co-host is still refused 44 s later
    h.clock.now += 44_000;
    const refused = first(
      sendFrame(h.core, co.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 1 }),
    );
    expect(refused).toMatchObject({ code: "FORBIDDEN" });
    // the adapter keeps the countdown right whichever way the local clock is off
    for (const offset of [-skew, 0, skew]) {
      const serverNow = 5_000_000;
      expect(rebaseDeadline(serverNow + 30_000, serverNow, serverNow + offset)).toBe(
        serverNow + offset + 30_000,
      );
    }
  });

  test("26: owner recovery: the same sub gets a new owner device and the old one is revoked", () => {
    const h = createHarness();
    expect(h.core.createOwnerDevice("someone-else")).toEqual({ ok: false, code: "FORBIDDEN" });
    const fresh = h.core.createOwnerDevice("owner-sub");
    if (!fresh.ok) throw new Error(fresh.code);
    // the lost phone (also the active operator) loses its token and its seat at once
    expect(fresh.revoked).toEqual([h.owner.deviceId]);
    expect(fresh.operatorChanged).toBe(true);
    expect(h.core.authenticate(h.owner.token)).toBeNull();
    expect(
      h.core.handleFrame(h.owner.deviceId, JSON.stringify({ t: "resume", rev: 0 })).close?.code,
    ).toBe(4001);
    expect(h.core.authenticate(fresh.token)).toMatchObject({ role: "owner" });
    const take = first(
      sendFrame(h.core, fresh.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 2 }),
    );
    expect(take.t).toBe("ack");
    expect(position(h)).toEqual({ rev: 0, epoch: 3 });
  });

  test("26c: same-account second operator: lower role, nothing is revoked, other accounts are refused, quota applies", () => {
    const h = createHarness();
    expect(h.core.addOperatorDevice("someone-else")).toEqual({ ok: false, code: "FORBIDDEN" });
    const before = position(h);
    const second = h.core.addOperatorDevice("owner-sub");
    if (!second.ok) throw new Error(second.code);
    expect(h.core.authenticate(h.owner.token)).toMatchObject({ role: "owner" });
    expect(h.core.authenticate(second.token)).toMatchObject({ role: "operator" });
    // the seat is untouched: the first device still operates, the second only observes until it takes over
    expect(position(h)).toEqual(before);
    expect(first(sendFrame(h.core, h.owner.deviceId, cmdFrame(0, 1, SELECT))).t).toBe("ack");
    expect(first(sendFrame(h.core, second.deviceId, cmdFrame(1, 1, REVEAL)))).toMatchObject({
      code: "STALE_EPOCH",
    });
    // quota: owner + operator + 2 co-hosts fill the privileged cap, the next add is refused
    coHost(h);
    coHost(h);
    expect(h.core.addOperatorDevice("owner-sub")).toEqual({ ok: false, code: "ROOM_FULL" });
    // an audience view is unchanged by any of this: no answer or note ever appears in it
    expect(h.core.viewerState()).not.toContain("ANS_");
    expect(h.core.viewerState()).not.toContain("NOTE_");
  });

  test("26e: the self-minted operator runs the game but cannot revoke, mint, label, release, finish or end", () => {
    const h = createHarness();
    const op = h.core.addOperatorDevice("owner-sub");
    if (!op.ok) throw new Error(op.code);
    const take = first(
      sendFrame(h.core, op.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 1 }),
    );
    expect(take.t).toBe("ack");
    // it can drive the game, including undo
    expect(first(sendFrame(h.core, op.deviceId, cmdFrame(0, 2, SELECT))).t).toBe("ack");
    for (const [rev, c] of [
      [1, REVEAL],
      [2, AWARD],
      [3, { type: "undo" }],
    ] as const) {
      expect(first(sendFrame(h.core, op.deviceId, cmdFrame(rev, 2, c))).t).toBe("ack");
    }
    for (const c of [{ type: "finish_early" }, { type: "restart" }]) {
      expect(first(sendFrame(h.core, op.deviceId, cmdFrame(4, 2, c)))).toMatchObject({
        code: "FORBIDDEN",
      });
    }
    const admin = (a: unknown): unknown =>
      first(sendFrame(h.core, op.deviceId, { t: "admin", id: crypto.randomUUID(), a }));
    // revoke is refused whatever the target is: another device, an unknown one, an owner
    expect(admin({ type: "revoke", deviceId: h.owner.deviceId })).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(admin({ type: "revoke", deviceId: crypto.randomUUID() })).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(admin({ type: "mint", kind: "viewer" })).toMatchObject({ code: "FORBIDDEN" });
    expect(admin({ type: "mint", kind: "privileged" })).toMatchObject({ code: "FORBIDDEN" });
    expect(admin({ type: "revoke_viewers" })).toMatchObject({ code: "FORBIDDEN" });
    expect(admin({ type: "label", deviceId: h.owner.deviceId, label: "x" })).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(admin({ type: "close" })).toMatchObject({ code: "FORBIDDEN" });
    expect(
      first(sendFrame(h.core, op.deviceId, { t: "release", id: crypto.randomUUID(), epoch: 2 })),
    ).toMatchObject({ code: "FORBIDDEN" });
    // pairing a display is minting a device too
    expect(h.core.pairViewer(op.token, "owner-sub", "a".repeat(64))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    // it never sees the viewer or invite codes the owner mints
    const mintOut = sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "mint", kind: "viewer" },
    });
    expect(mintOut.mint).toBeDefined();
    const codes = (JSON.parse(h.core.snapshot(op.deviceId)) as { priv: { codes: unknown[] } }).priv
      .codes;
    expect(codes).toEqual([]);
    // the owner device can always take the seat back
    const back = first(
      sendFrame(h.core, h.owner.deviceId, {
        t: "takeover",
        id: crypto.randomUUID(),
        expectEpoch: 2,
      }),
    );
    expect(back.t).toBe("ack");
  });

  test("26f: recovery revokes the self-minted operators too, and operators/self is refused for the cooldown", () => {
    const h = createHarness();
    const op = h.core.addOperatorDevice("owner-sub");
    if (!op.ok) throw new Error(op.code);
    const recovered = h.core.createOwnerDevice("owner-sub");
    if (!recovered.ok) throw new Error(recovered.code);
    expect(recovered.revoked.toSorted()).toEqual([h.owner.deviceId, op.deviceId].toSorted());
    expect(h.core.authenticate(op.token)).toBeNull();
    expect(h.core.authenticate(recovered.token)).toMatchObject({ role: "owner" });
    // exactly one live owner device
    const roles = (
      JSON.parse(h.core.snapshot(recovered.deviceId)) as { priv: { devices: { role: string }[] } }
    ).priv.devices.map((d) => d.role);
    expect(roles).toEqual(["owner"]);
    // a thief who still holds a live session cannot re-mint right away
    expect(h.core.addOperatorDevice("owner-sub")).toEqual({ ok: false, code: "RATE_LIMITED" });
    h.clock.now += LIMITS.selfOperatorCooldownMs - 1;
    expect(h.core.addOperatorDevice("owner-sub")).toEqual({ ok: false, code: "RATE_LIMITED" });
    h.clock.now += 1;
    expect(h.core.addOperatorDevice("owner-sub").ok).toBe(true);
  });

  test("26g: recovery leaves a thief no co-host power: redeemed seats and held invite codes both die", () => {
    const h = createHarness();
    const thief = coHost(h); // redeemed before recovery
    const held = mint(h, "privileged"); // minted, kept for after
    const recovered = h.core.createOwnerDevice("owner-sub");
    if (!recovered.ok) throw new Error(recovered.code);
    expect(recovered.revoked).toContain(thief.deviceId);
    expect(recovered.revokedCodes).toContain(held);
    expect(h.core.authenticate(thief.token)).toBeNull();
    expect(
      h.core.handleFrame(thief.deviceId, JSON.stringify({ t: "resume", rev: 0 })).close?.code,
    ).toBe(4001);
    // the code held until after recovery is dead, even for another account
    expect(h.core.redeemPrivileged(held, "thief-account")).toEqual({
      ok: false,
      code: "CODE_INVALID",
    });
    // legitimate flow: the new owner mints a fresh code and a co-host joins and still works
    const fresh = mint({ ...h, owner: recovered }, "privileged");
    const legit = h.core.redeemPrivileged(fresh, "owner-sub");
    expect(legit.ok).toBe(true);
    if (!legit.ok) return;
    expect(h.core.authenticate(legit.token)).toMatchObject({ role: "co_host" });
  });

  test("26h: a room created under the old schema (no operator role) answers ROOM_TOO_OLD, not a 500", () => {
    const h = createHarness();
    const ddl = (
      h.db.query("SELECT sql FROM sqlite_master WHERE name='devices'").get() as { sql: string }
    ).sql;
    const old = ddl.replace("'owner','operator','co_host'", "'owner','co_host'");
    expect(old).not.toBe(ddl);
    h.db.exec("ALTER TABLE devices RENAME TO devices_new");
    h.db.exec(old);
    h.db.exec("INSERT INTO devices SELECT * FROM devices_new");
    h.db.exec("DROP TABLE devices_new");
    expect(h.core.addOperatorDevice("owner-sub")).toEqual({ ok: false, code: "ROOM_TOO_OLD" });
    expect(h.core.authenticate(h.owner.token)).toMatchObject({ role: "owner" });
  });

  test("26d: a closed room adds no operator", () => {
    const h = createHarness();
    sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "close" },
    });
    expect(h.core.addOperatorDevice("owner-sub")).toEqual({ ok: false, code: "ROOM_CLOSED" });
  });

  test("26b: owner + 3 co-hosts, owner phone lost: recovery still succeeds (slot freed)", () => {
    const h = createHarness();
    for (let i = 0; i < 3; i += 1) coHost(h);
    const full = h.core.redeemPrivileged(mint(h, "privileged"), "extra");
    expect(full).toEqual({ ok: false, code: "ROOM_FULL" });
    const fresh = h.core.createOwnerDevice("owner-sub");
    expect(fresh.ok).toBe(true);
    expect(h.core.authenticate(h.owner.token)).toBeNull();
    // every co-host is revoked too: legitimate ones re-redeem a fresh code
    const roles = (
      JSON.parse(h.core.snapshot((fresh as { deviceId: string }).deviceId)) as {
        priv: { devices: { role: string }[] };
      }
    ).priv.devices.map((d) => d.role);
    expect(roles).toEqual(["owner"]);
  });

  test("M4: a mint whose Registry write failed is rolled back: no code, no log entry, a nack", () => {
    const h = createHarness();
    const id = "00000000-0000-4000-8000-0000000000b1";
    const out = sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id,
      a: { type: "mint", kind: "viewer" },
    });
    const minted = out.mint;
    if (!minted) throw new Error("no mint");
    const nack = JSON.parse(h.core.failMint(h.owner.deviceId, id, minted.code)) as { code: string };
    expect(nack.code).toBe("INTERNAL");
    const codes = (JSON.parse(h.core.snapshot(h.owner.deviceId)) as { priv: { codes: unknown[] } })
      .priv.codes;
    expect(codes).toEqual([]);
    expect(h.core.redeemViewer(minted.code)).toEqual({ ok: false, code: "CODE_INVALID" });
    // the same id can be retried and mints a fresh code instead of replaying the failure
    const again = sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id,
      a: { type: "mint", kind: "viewer" },
    });
    expect(again.mint?.code).toBeDefined();
    expect(JSON.parse(again.reply[0] ?? "{}")).toMatchObject({ t: "ack", replay: false });
  });

  test("M2: flow A stores only a token hash; the paired viewer authenticates with the display's token", () => {
    const h = createHarness();
    const token = newToken();
    const paired = h.core.pairViewer(h.owner.token, "owner-sub", sha256Hex(token));
    if (!paired.ok) throw new Error(paired.code);
    expect(h.core.authenticate(token)).toMatchObject({ deviceId: paired.deviceId, role: "viewer" });
    expect(h.core.pairViewer(h.owner.token, "mallory", sha256Hex(newToken()))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    // the same hash twice is refused instead of colliding on the UNIQUE index
    expect(h.core.pairViewer(h.owner.token, "owner-sub", sha256Hex(token))).toEqual({
      ok: false,
      code: "INTERNAL",
    });
  });

  test("27: a lost ack on takeover or mint replays the result exactly once", () => {
    const h = createHarness();
    const b = ownerTwo(h);
    const takeover = { t: "takeover", id: "00000000-0000-4000-8000-0000000000a1", expectEpoch: 1 };
    expect(first(sendFrame(h.core, b.deviceId, takeover)).t).toBe("ack");
    expect(first(sendFrame(h.core, b.deviceId, takeover))).toMatchObject({
      t: "ack",
      replay: true,
    });
    expect(position(h).epoch).toBe(2);

    const mintFrame = {
      t: "admin",
      id: "00000000-0000-4000-8000-0000000000a2",
      a: { type: "mint", kind: "viewer" },
    };
    const one = sendFrame(h.core, b.deviceId, mintFrame);
    const two = sendFrame(h.core, b.deviceId, mintFrame);
    expect(one.registry).toHaveLength(1);
    expect(first(two)).toMatchObject({ replay: true });
    expect(two.registry).toBeUndefined();
    const live = (JSON.parse(h.core.snapshot(b.deviceId)) as { priv: { codes: unknown[] } }).priv
      .codes;
    expect(live).toHaveLength(1);
  });
});

describe("autostart on the server clock", () => {
  const select = {
    type: "select_question",
    theme: 0,
    question: 0,
    autostart: { seconds: 20, delay: 5 },
  };

  test("waiting, then running from absolute timestamps, identical after a rebuild; host clocks are not consulted", () => {
    const h = createHarness();
    const t0 = h.clock.now;
    expect(drive(h, select).t).toBe("ack");
    expect(view(h.core)).toMatchObject({
      timerStartsAt: t0 + 5000,
      timerEndsAt: null,
      timerRunning: false,
    });
    h.clock.now = t0 + 5000;
    const settled = view(h.core);
    expect(settled).toMatchObject({
      timerStartsAt: null,
      timerEndsAt: t0 + 5000 + 20_000,
      timerRunning: true,
    });
    // a rebuilt object (eviction) agrees, and so does a later command that persists it
    expect(view(h.rebuild())).toEqual(settled);
    expect(drive(h, { type: "pause_timer" }).t).toBe("ack");
    expect(view(h.core)["timerEndsAt"]).toBeNull();
  });

  test("start now and cancel autostart over the wire; never armed without the parameter", () => {
    const h = createHarness();
    drive(h, select);
    expect(drive(h, { type: "resume_timer" }).t).toBe("ack");
    expect(view(h.core)).toMatchObject({ timerStartsAt: null, timerEndsAt: h.clock.now + 20_000 });
    const g = createHarness();
    drive(g, { type: "select_question", theme: 0, question: 0 });
    expect(view(g.core)).toMatchObject({ timerStartsAt: null, timerDuration: 0 });
    drive(g, { type: "cancel_question" });
    drive(g, select);
    expect(drive(g, { type: "reset_timer" }).t).toBe("ack");
    expect(view(g.core)).toMatchObject({
      timerStartsAt: null,
      timerEndsAt: null,
      timerDuration: 20,
    });
  });
});

describe("viewers and leaks (scenarios 10, 11, 13, 16)", () => {
  test("10: a viewer command closes the socket with 1008 and changes nothing; code kinds do not mix", () => {
    const h = createHarness();
    const v = viewer(h);
    drive(h, SELECT);
    const before = h.core.viewerState();
    const out = sendFrame(h.core, v.deviceId, cmdFrame(1, 1, REVEAL));
    expect(out.close).toEqual({ code: 1008, reason: "policy" });
    expect(out.reply).toEqual([]);
    expect(h.core.viewerState()).toBe(before);
    for (const junk of [
      "not json",
      JSON.stringify({ t: "ping", clientNow: 1 }),
      "x".repeat(5000),
    ]) {
      expect(h.core.handleFrame(v.deviceId, junk).close?.code).toBe(1008);
    }
    expect(h.core.redeemPrivileged(mint(h, "viewer"), "guest")).toEqual({
      ok: false,
      code: "CODE_INVALID",
    });
    expect(h.core.redeemViewer(mint(h, "privileged"))).toEqual({ ok: false, code: "CODE_INVALID" });
  });

  test("11 and 16: a late viewer and an award before reveal never see the answer", () => {
    const h = createHarness();
    drive(h, SELECT);
    const v = viewer(h);
    const snap = h.core.snapshot(v.deviceId);
    expect(snap).not.toContain("ANS_");
    expect(snap).not.toContain("NOTE_");
    expect((JSON.parse(snap) as { view: { reveal: boolean } }).view.reveal).toBe(false);
    drive(h, AWARD);
    const state = h.core.viewerState();
    expect(state).not.toContain("ANS_");
    const frame = JSON.parse(state) as { view: Record<string, unknown> };
    expect(frame.view["reveal"]).toBe(false);
    expect("answerText" in frame.view).toBe(false);
    expect(frame.view["stage"]).toBe("verdict");
  });

  test("viewer and privileged quiz revisions differ (a viewer cannot brute-force the answer hash)", () => {
    const h = createHarness();
    const v = viewer(h);
    const pub = (JSON.parse(h.core.snapshot(v.deviceId)) as { quizRev: string }).quizRev;
    const priv = (JSON.parse(h.core.snapshot(h.owner.deviceId)) as { quizRev: string }).quizRev;
    expect(pub).not.toBe(priv);
    const again = JSON.parse(h.core.snapshot(v.deviceId, pub)) as { quiz?: unknown };
    expect(again.quiz).toBeUndefined();
    expect((JSON.parse(h.core.snapshot(v.deviceId)) as { quiz?: unknown }).quiz).toBeDefined();
  });

  test("13: a core rebuilt over the same SQLite shows the same view, timer and undo", () => {
    const h = createHarness();
    drive(h, SELECT);
    drive(h, { type: "start_timer", seconds: 30 });
    const before = h.core.viewerState();
    const rebuilt = h.rebuild();
    expect(rebuilt.viewerState()).toBe(before);
    expect(view(rebuilt)["timerEndsAt"]).toBe(h.clock.now + 30_000);
    drive(h, AWARD);
    const after = h.rebuild();
    const snap = JSON.parse(after.snapshot(h.owner.deviceId)) as {
      rev: number;
      epoch: number;
      priv: { canUndo: boolean };
    };
    expect(snap.priv.canUndo).toBe(true);
    const undo = first(
      sendFrame(after, h.owner.deviceId, cmdFrame(snap.rev, snap.epoch, { type: "undo" })),
    );
    expect(undo.t).toBe("ack");
  });
});

describe("credentials and caps (scenario 19, room side)", () => {
  test("a code is single-use for privileged, the 21st viewer gets ROOM_FULL, expiry is CODE_INVALID", () => {
    const h = createHarness();
    const code = mint(h, "privileged");
    expect(h.core.redeemPrivileged(code, "g1").ok).toBe(true);
    expect(h.core.redeemPrivileged(code, "g2")).toEqual({ ok: false, code: "CODE_INVALID" });

    const vcode = mint(h, "viewer");
    for (let i = 0; i < LIMITS.viewers; i += 1) expect(h.core.redeemViewer(vcode).ok).toBe(true);
    expect(h.core.redeemViewer(vcode)).toEqual({ ok: false, code: "CODE_INVALID" });
    const fresh = mint(h, "viewer");
    expect(h.core.redeemViewer(fresh)).toEqual({ ok: false, code: "ROOM_FULL" });

    const g = createHarness();
    const expiring = mint(g, "viewer");
    g.clock.now += LIMITS.viewerCodeTtlMs;
    expect(g.core.redeemViewer(expiring)).toEqual({ ok: false, code: "CODE_INVALID" });
  });

  test("revoke closes one device; revoke_viewers closes them all; tokens stop working", () => {
    const h = createHarness();
    const v1 = viewer(h);
    const v2 = viewer(h);
    const revoke = sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "revoke", deviceId: v1.deviceId },
    });
    expect(revoke.kick).toEqual([{ deviceId: v1.deviceId, code: 4001 }]);
    expect(h.core.authenticate(v1.token)).toBeNull();
    expect(
      h.core.handleFrame(v1.deviceId, JSON.stringify({ t: "resume", rev: 0 })).close?.code,
    ).toBe(4001);
    const all = sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "revoke_viewers" },
    });
    expect(all.kick?.map((k) => k.deviceId)).toEqual([v2.deviceId]);
    expect(h.core.authenticate(v2.token)).toBeNull();
    expect(h.core.authenticate(h.owner.token)).not.toBeNull();
  });

  test("disconnecting a display that never attached or is already gone succeeds, every time", () => {
    const h = createHarness();
    const admin = (a: unknown): unknown =>
      first(sendFrame(h.core, h.owner.deviceId, { t: "admin", id: crypto.randomUUID(), a }));
    // no display at all: disconnect-all is a no-op ack
    expect(admin({ type: "revoke_viewers" })).toMatchObject({ t: "ack" });
    // a display that was paired but whose screen is off (no socket was ever open)
    const v = viewer(h);
    expect(h.presence.connected(v.deviceId)).toBe(false);
    expect(admin({ type: "revoke", deviceId: v.deviceId })).toMatchObject({ t: "ack" });
    // the same device again (a stale list on another phone): still an ack, not an error
    expect(admin({ type: "revoke", deviceId: v.deviceId })).toMatchObject({ t: "ack" });
    expect(admin({ type: "revoke", deviceId: crypto.randomUUID() })).toMatchObject({ t: "ack" });
    viewer(h);
    expect(admin({ type: "revoke_viewers" })).toMatchObject({ t: "ack" });
    expect(admin({ type: "revoke_viewers" })).toMatchObject({ t: "ack" });
    // the host cannot disconnect itself
    expect(admin({ type: "revoke", deviceId: h.owner.deviceId })).toMatchObject({
      code: "INVALID_TRANSITION",
    });
    // and the host's own state frame still validates afterwards
    expect(() => h.core.privState(h.owner.deviceId)).not.toThrow();
  });

  test("seeded room: scores, answered tiles, turn and the open question carry over; nothing leaks", () => {
    const h = createHarness(markedQuiz(), "owner-sub", {
      seed: {
        scores: [300, 100],
        answered: ["0:0", "1:1"],
        currentTeamIndex: 1,
        currentTeamId: "team-2",
        open: { themeIndex: 0, questionIndex: 2 },
        reveal: false,
        pickedOption: null,
      },
    });
    const v = view(h.core);
    expect((v["teams"] as { score: number }[]).map((t) => t.score)).toEqual([300, 100]);
    expect(v["answered"]).toEqual(["0:0", "1:1"]); // the key outside the quiz is dropped
    expect(v["currentTeamId"]).toBe("team-2");
    expect(v["stage"]).toBe("question");
    expect(v["reveal"]).toBe(false);
    expect(JSON.stringify(v)).not.toContain("ANS_");
    expect(h.core.viewerState()).not.toContain("NOTE_");
  });

  test("seeded room: a bad seed is refused, never half applied", () => {
    const ok = {
      scores: [0, 0],
      answered: [],
      currentTeamIndex: 0,
      open: null,
      reveal: false,
      pickedOption: null,
    };
    expect(createSeeded(ok).ok).toBe(true);
    expect(createSeeded({ ...ok, scores: [0] })).toEqual({ ok: false, code: "BAD_MESSAGE" });
    expect(createSeeded({ ...ok, scores: [0, Number.POSITIVE_INFINITY] }).ok).toBe(false);
    expect(createSeeded({ ...ok, extra: 1 }).ok).toBe(false);
    expect(createSeeded({ ...ok, currentTeamIndex: 7 }).ok).toBe(false);
    // answered keys must be canonical `t:q`, unique and real
    for (const answered of [["01:0"], ["0:0", "0:0"], ["0:0 "], ["99:99"], ["a:b"]]) {
      expect(createSeeded({ ...ok, answered }).ok).toBe(false);
    }
    expect(createSeeded({ ...ok, answered: ["0:0", "1:1"] }).ok).toBe(true);
    // a pick without a reveal is not a state the game can be in: dropped
    expect(
      createSeeded({ ...ok, open: { themeIndex: 0, questionIndex: 0 }, pickedOption: 1 }).ok,
    ).toBe(true);
  });

  test("permissions: co-host cannot mint privileged codes, close, or revoke a co-host", () => {
    const h = createHarness();
    const co = coHost(h);
    sendFrame(h.core, co.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 1 });
    const admin = (a: unknown): unknown =>
      first(sendFrame(h.core, co.deviceId, { t: "admin", id: crypto.randomUUID(), a }));
    expect(admin({ type: "mint", kind: "privileged" })).toMatchObject({ code: "FORBIDDEN" });
    expect(admin({ type: "close" })).toMatchObject({ code: "FORBIDDEN" });
    expect(admin({ type: "revoke", deviceId: h.owner.deviceId })).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(admin({ type: "mint", kind: "viewer" })).toMatchObject({ t: "ack" });
  });

  test("a standby co-host cannot command and sees no codes", () => {
    const h = createHarness();
    const co = coHost(h);
    const nack = first(sendFrame(h.core, co.deviceId, cmdFrame(0, 1, SELECT)));
    expect(nack).toMatchObject({ code: "STALE_EPOCH" });
    expect(
      (JSON.parse(h.core.snapshot(co.deviceId)) as { priv: { codes: unknown[] } }).priv.codes,
    ).toEqual([]);
  });

  test("close: later frames are ROOM_CLOSED and the alarm deletes", () => {
    const h = createHarness();
    const v = viewer(h);
    const out = sendFrame(h.core, h.owner.deviceId, {
      t: "admin",
      id: crypto.randomUUID(),
      a: { type: "close" },
    });
    expect(out.closeAll).toBe(true);
    expect(out.alarmAt).toBe(h.clock.now + LIMITS.closeDeleteMs);
    expect(first(sendFrame(h.core, h.owner.deviceId, cmdFrame(0, 1, SELECT)))).toMatchObject({
      code: "ROOM_CLOSED",
    });
    expect(
      h.core.handleFrame(v.deviceId, JSON.stringify({ t: "resume", rev: 0 })).close?.code,
    ).toBe(4002);
    expect(h.core.redeemViewer("ABCDEFGH")).toEqual({ ok: false, code: "ROOM_CLOSED" });
    expect(h.core.onAlarm()).toEqual({ action: "delete" });
  });
});

describe("expiry and probes (scenario 22)", () => {
  test("an active room reschedules, an idle or hard-expired room is deleted", () => {
    const h = createHarness();
    const created = h.clock.now;
    h.clock.now = created + LIMITS.idleMs;
    expect(h.core.onAlarm()).toEqual({ action: "delete" });

    const g = createHarness();
    const start = g.clock.now;
    g.clock.now = start + 6 * 3_600_000;
    drive(g, SELECT);
    g.clock.now = start + LIMITS.idleMs;
    expect(g.core.onAlarm()).toEqual({
      action: "reschedule",
      at: start + 6 * 3_600_000 + LIMITS.idleMs,
    });
    g.clock.now = start + 20 * 3_600_000;
    drive(g, REVEAL);
    g.clock.now = start + LIMITS.hardMs - 1;
    expect(g.core.onAlarm()).toEqual({ action: "reschedule", at: start + LIMITS.hardMs });
    g.clock.now = start + LIMITS.hardMs;
    expect(g.core.onAlarm()).toEqual({ action: "delete" });
  });

  test("a probe on an empty Durable Object answers 'gone' and writes nothing", () => {
    const db = new Database(":memory:");
    const statements: string[] = [];
    const inner = bunSql(db);
    const spy: Sql = {
      exec: (query, ...b) => {
        statements.push(query);
        return inner.exec(query, ...b);
      },
    };
    const core = new RoomCore({ ...testEnv(db, { now: 1 }, new FakePresence()), sql: spy });
    expect(core.authenticate("A".repeat(43))).toBeNull();
    expect(core.redeemViewer("ABCDEFGH")).toEqual({ ok: false, code: "ROOM_CLOSED" });
    expect(core.redeemPrivileged("ABCDEFGH", "s")).toEqual({ ok: false, code: "ROOM_CLOSED" });
    expect(core.createOwnerDevice("s")).toEqual({ ok: false, code: "ROOM_CLOSED" });
    expect(core.pairViewer("A".repeat(43), "s", "b".repeat(64))).toEqual({
      ok: false,
      code: "ROOM_CLOSED",
    });
    expect(core.handleFrame("x", "{}").close?.code).toBe(4002);
    expect(core.onAlarm()).toEqual({ action: "none" });
    expect(core.isLive()).toBe(false);
    expect(statements.every((s) => s.startsWith("SELECT"))).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 });
  });
});

const create = (body: unknown): unknown => {
  const h = new Database(":memory:");
  const core = new RoomCore(testEnv(h, { now: 1 }));
  return core.createRoom(typeof body === "string" ? body : JSON.stringify(body), "sub");
};

const held = (quiz: unknown, newContent: boolean) =>
  new RoomCore(
    testEnv(new Database(":memory:"), { now: 1 }, new FakePresence(), newContent),
  ).createRoom(JSON.stringify({ quiz, teams: ["a", "b"] }), "sub");

describe("distribution hold (server side)", () => {
  test("while held a 6-option / 2-option quiz is QUIZ_INVALID, 4 options still create; released it is accepted", () => {
    for (const n of [6, 2]) {
      expect(held(markedQuiz(n), false)).toEqual({ ok: false, code: "QUIZ_INVALID" });
      expect(held(markedQuiz(n), true).ok).toBe(true);
    }
    expect(held(markedQuiz(4), false).ok).toBe(true);
  });
});

describe("limits (scenario 23)", () => {
  test("a 257 KB upload is TOO_LARGE, non-library images and bad quizzes are QUIZ_INVALID", () => {
    expect(create("x".repeat(257 * 1024))).toEqual({ ok: false, code: "TOO_LARGE" });
    expect(create("{nope")).toEqual({ ok: false, code: "BAD_MESSAGE" });

    // a local-file name can never be served from the owner's library pool
    const withImage = markedQuiz();
    const firstQuestion = withImage.themes[0]?.questions[0];
    if (firstQuestion) firstQuestion.text = "look [[img:cat.webp]]";
    expect(create({ quiz: withImage, teams: ["a", "b"] })).toEqual({
      ok: false,
      code: "QUIZ_INVALID",
    });

    const noteImage = markedQuiz();
    const q = noteImage.themes[0]?.questions[0];
    if (q) q.notes = "[[img:x.png]]";
    expect(create({ quiz: noteImage })).toEqual({ ok: false, code: "QUIZ_INVALID" });

    const broken = markedQuiz();
    const target = broken.themes[0]?.questions[1];
    if (target?.type === "choice") target.correct = 9;
    expect(create({ quiz: broken })).toEqual({ ok: false, code: "QUIZ_INVALID" });
    // known schema-3 content is playable now; unknown question types are still refused.
    expect(create({ quiz: { ...markedQuiz(), schema: 3 } })).toMatchObject({ ok: true });
    expect(
      create({
        quiz: {
          schema: 3,
          title: "Future",
          version: "1",
          themes: [{ name: "T", questions: [{ type: "number", text: "Q", answer: 42 }] }],
        },
      }),
    ).toEqual({ ok: false, code: "QUIZ_INVALID" });
    expect(create({ quiz: { schema: 2, extra: 1 } })).toEqual({
      ok: false,
      code: "QUIZ_INVALID",
    });
    expect(create({ quiz: markedQuiz(), teams: ["a"], surplus: true })).toEqual({
      ok: false,
      code: "BAD_MESSAGE",
    });
  });
});

describe("schema 3 pass-through fields", () => {
  test("create accepts and preserves quiz, theme and question extras; schema 2 stays strict", () => {
    const quiz = {
      schema: 3,
      title: "Extras",
      version: "1",
      meta: { source: "future" },
      themes: [
        {
          name: "T",
          hint: "theme-hint",
          questions: [
            {
              type: "multi",
              text: "Pick",
              options: ["A", "B", "C", "D"],
              correct: [0, 2],
              extra: { tag: "question-extra" },
            },
          ],
        },
      ],
    };
    const h = createHarness(quiz);
    const stored = h.db.query("SELECT quiz_json FROM room").get() as { quiz_json: string };
    expect(JSON.parse(stored.quiz_json)).toEqual(quiz);
    expect(
      create({
        quiz: {
          schema: 2,
          title: "Strict",
          version: "1",
          themes: [{ name: "T", questions: [{ type: "text", text: "Q", answer: "A", hint: "x" }] }],
        },
      }),
    ).toEqual({ ok: false, code: "QUIZ_INVALID" });
  });
});

describe("command log", () => {
  test("only accepted commands are logged; pruning keeps the newest 256 and everything inside the replay window", () => {
    const h = createHarness();
    drive(h, SELECT);
    drive(h, { type: "undo" });
    sendFrame(h.core, h.owner.deviceId, cmdFrame(2, 1, { type: "continue" }));
    expect(h.db.query("SELECT COUNT(*) AS n FROM commands").get()).toEqual({ n: 1 });
    const count = (): number =>
      (h.db.query("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
    const burst = (n = 400): void => {
      for (let i = 0; i < n; i += 1)
        drive(h, { type: "adjust_score", teamId: "team-1", delta: i % 2 === 0 ? 1 : -1 });
    };
    // M6: a burst inside the replay window is never pruned, however long the log gets.
    burst();
    expect(count()).toBeGreaterThanOrEqual(400);
    // Past the window the next prune drops the old rows beyond the newest 256.
    h.clock.now += LIMITS.replayMs + 1;
    burst(128);
    expect(count()).toBeLessThanOrEqual(256 + 64);
    expect(count()).toBeGreaterThan(128);
  });

  test("a state frame stays well under 16 KB", () => {
    const h = createHarness();
    drive(h, SELECT);
    drive(h, REVEAL);
    expect(new TextEncoder().encode(h.core.viewerState()).length).toBeLessThan(LIMITS.stateBytes);
  });
});

describe("display-side confirm payload and server-state language", () => {
  test("a pairing and a redeem tell the display the quiz title and host label, nothing else", () => {
    const h = createHarness();
    const paired = h.core.pairViewer(h.owner.token, "owner-sub", sha256Hex(newToken()));
    expect(paired).toEqual({
      ok: true,
      deviceId: expect.any(String),
      title: "Leak quiz",
      hostLabel: "",
    });
    const code = mint(h, "viewer");
    const redeemed = h.core.redeemViewer(code);
    expect(redeemed).toMatchObject({ ok: true, title: "Leak quiz", hostLabel: "" });
    expect(JSON.stringify([paired, redeemed])).not.toMatch(/ANS_|NOTE_/);
  });

  test("default device labels are empty: server state holds no translated text", () => {
    const h = createHarness();
    const labels = h.db.query("SELECT label FROM devices").all() as { label: string }[];
    expect(labels.length).toBeGreaterThan(0);
    for (const row of labels) expect(row.label).toBe("");
  });
});

describe("verdict auto-return (server clock, no translated text)", () => {
  test("award arms returnAt from the server clock, hold cancels it, junk delays are refused", () => {
    const h = createHarness();
    drive(h, SELECT);
    expect(drive(h, { type: "award_points", correct: true, autoReturn: 4 }).t).toBe("nack");
    const at = h.clock.now;
    expect(drive(h, { type: "award_points", correct: true, autoReturn: 5 }).t).toBe("ack");
    expect(view(h.core)["verdict"]).toMatchObject({ returnAt: at + 5000, returnMs: 5000 });
    // snapshots announce the capability so clients can gate `autoReturn`
    expect(JSON.parse(h.core.snapshot(h.owner.deviceId)).features).toContain("verdict_return");
    expect(drive(h, { type: "hold_verdict" }).t).toBe("ack");
    expect(view(h.core)["verdict"]).toMatchObject({ returnAt: null, returnMs: 5000 });
    expect(drive(h, { type: "hold_verdict" }).t).toBe("nack");
  });
});

describe("rows written before the auto-return fields existed", () => {
  test("a stored verdict without returnAt/returnMs loads as a manual verdict", () => {
    const h = createHarness();
    drive(h, SELECT);
    drive(h, AWARD);
    h.db
      .query("UPDATE game SET verdict_json=? WHERE id=1")
      .run('{"correct":true,"awarded":100,"teamName":"A"}');
    expect(view(h.core)["verdict"]).toEqual({
      correct: true,
      awarded: 100,
      teamName: "A",
      returnAt: null,
      returnMs: 0,
    });
    // and the viewer frame still validates (strict schema)
    expect(drive(h, { type: "continue" }).t).toBe("ack");
  });
});

describe("hold_verdict after the countdown ran out", () => {
  test("is refused on the server clock", () => {
    const h = createHarness();
    drive(h, SELECT);
    drive(h, { type: "award_points", correct: true, autoReturn: 3 });
    h.clock.now += 3000;
    expect(drive(h, { type: "hold_verdict" }).t).toBe("nack");
  });
});

const freshCore = () =>
  new RoomCore(testEnv(new Database(":memory:"), { now: 1_000_000 }, new FakePresence()));
const who = (sub: string, sref: string, authTime: number) => ({ sub, sref, authTime });

describe("create contract and session-bound credentials", () => {
  const body = JSON.stringify({ quiz: markedQuiz(), teams: ["A", "B"] });

  test("the same owner token replays the create (no re-seed); another token is refused", () => {
    const core = freshCore();
    const token = newToken();
    const made = core.createRoom(body, "owner-sub", "S1", token);
    if (!made.ok) throw new Error(made.code);
    expect(made.token).toBe(token);
    core.handleFrame(
      made.deviceId,
      JSON.stringify(cmdFrame(0, 1, { type: "adjust_score", teamId: "team-1", delta: 5 })),
    );
    const again = core.createRoom(body, "owner-sub", "S1", token);
    expect(again).toMatchObject({ ok: true, deviceId: made.deviceId, replay: true });
    expect(core.snapshot(made.deviceId)).toContain('"score":5'); // untouched by the retry
    expect(core.createRoom(body, "owner-sub", "S1", newToken())).toEqual({
      ok: false,
      code: "INTERNAL",
    });
    expect(core.createRoom(body, "someone-else", "S1", token).ok).toBe(false);
  });

  test("a privileged device always carries a session; a viewer never does", () => {
    const h = createHarness();
    expect(() =>
      h.db
        .query(
          "INSERT INTO devices(device_id,role,sub,label,token_hash,created_at) VALUES('x','co_host','s','','h',1)",
        )
        .run(),
    ).toThrow();
    expect(() =>
      h.db
        .query(
          "INSERT INTO devices(device_id,role,label,token_hash,created_at,sref) VALUES('y','viewer','','h2',1,'S')",
        )
        .run(),
    ).toThrow();
  });

  test("rebind: same account only; owner needs a recent login; operator does not; stale generation never", () => {
    const core = freshCore();
    const owner = core.createRoom(body, "o", "S1", newToken());
    if (!owner.ok) throw new Error(owner.code);
    const op = core.addOperatorDevice("o", "S1");
    if (!op.ok) throw new Error(op.code);
    const now = 2_000_000;
    expect(core.rebind(owner.deviceId, who("x", "S2", now), now, 300)).toBe(false);
    expect(core.rebind(owner.deviceId, who("o", "S2", now - 301), now, 300)).toBe(false);
    expect(core.rebind(op.deviceId, who("o", "S2", now - 99_999), now, 300)).toBe(true);
    expect(core.bound(op.deviceId)?.sref).toBe("S2");
    expect(core.rebind(owner.deviceId, who("o", "S3", now - 299), now, 300)).toBe(true);
    // recovery: the generation moves on, the old devices can never rebind or authenticate
    const recovered = core.createOwnerDevice("o", "S3");
    if (!recovered.ok) throw new Error(recovered.code);
    expect(core.rebind(op.deviceId, who("o", "S3", now), now, 300)).toBe(false);
    expect(core.rebind(owner.deviceId, who("o", "S3", now), now, 300)).toBe(false);
    expect(core.rebind(recovered.deviceId, who("o", "S4", now), now, 300)).toBe(true);
  });
});

describe("dynamic team management in a connected room", () => {
  type TeamView = { id: string; name: string; score: number; colorIndex: number };
  const snap = (h: Harness) =>
    JSON.parse(h.core.snapshot(h.owner.deviceId)) as {
      view: { teams: TeamView[]; currentTeamId: string | null; answered: string[] };
      priv: {
        session: {
          teams: (TeamView & { archived?: boolean })[];
          currentTeamId: string;
          answerHistory?: {
            themeIndex: number;
            questionIndex: number;
            teamId: string;
            awarded: number;
          }[];
        };
        canUndo: boolean;
      };
      features: string[];
    };
  const teamIds = (h: Harness): string[] => (view(h.core)["teams"] as TeamView[]).map((t) => t.id);

  test("add, rename, recolor, reorder, score and turn use team ids and broadcast to viewers", () => {
    const h = createHarness();
    expect(snap(h).features).toEqual(["verdict_return"]);
    expect(teamIds(h)).toEqual(["team-1", "team-2"]);
    expect(view(h.core)["currentTeamId"]).toBe("team-1");

    expect(drive(h, { type: "add_team", name: "Gamma" }).t).toBe("ack");
    expect(teamIds(h)).toEqual(["team-1", "team-2", "team-3"]);
    expect(view(h.core)["currentTeamId"]).toBe("team-1");
    expect(drive(h, { type: "rename_team", teamId: "team-3", name: "Delta" }).t).toBe("ack");
    expect(drive(h, { type: "rename_team", teamId: "team-3", name: "Red" }).t).toBe("nack");
    expect(drive(h, { type: "set_team_color", teamId: "team-3", colorIndex: 8 }).t).toBe("ack");
    expect(drive(h, { type: "adjust_score", teamId: "team-3", delta: 100 }).t).toBe("ack");
    expect(drive(h, { type: "set_turn", teamId: "team-3" }).t).toBe("ack");
    expect(view(h.core)["currentTeamId"]).toBe("team-3");
    expect(drive(h, { type: "move_team", teamId: "team-3", direction: "up" }).t).toBe("ack");
    expect(teamIds(h)).toEqual(["team-1", "team-3", "team-2"]);
    const moved = view(h.core);
    expect(moved["currentTeamId"]).toBe("team-3");
    expect((moved["teams"] as TeamView[])[1]).toMatchObject({
      id: "team-3",
      name: "Delta",
      score: 100,
      colorIndex: 8,
    });

    // Awarding a point passes the turn to the next active team in the new order.
    expect(drive(h, SELECT).t).toBe("ack");
    expect(drive(h, AWARD).t).toBe("ack");
    const after = view(h.core);
    expect(after["currentTeamId"]).toBe("team-2");
    expect((after["teams"] as TeamView[]).find((team) => team.id === "team-3")?.score).toBe(200);
  });

  test("archive hides a used team from the projector and standings while keeping its history", () => {
    const h = createHarness();
    expect(drive(h, SELECT).t).toBe("ack");
    expect(drive(h, AWARD).t).toBe("ack");
    // Team 1 scored and cannot be removed; team 3 never played and can be added then removed.
    expect(drive(h, { type: "remove_team", teamId: "team-1" }).t).toBe("nack");
    expect(drive(h, { type: "add_team", name: "Unused" }).t).toBe("ack");
    expect(drive(h, { type: "remove_team", teamId: "team-3" }).t).toBe("ack");
    expect(teamIds(h)).toEqual(["team-1", "team-2"]);
    expect(drive(h, { type: "archive_team", teamId: "team-1" }).t).toBe("ack");
    const publicView = view(h.core);
    expect((publicView["teams"] as TeamView[]).map((team) => team.id)).toEqual(["team-2"]);
    expect(JSON.stringify(publicView)).not.toContain('"team-1"');
    const state = snap(h);
    expect(state.priv.session.teams.find((team) => team.id === "team-1")).toMatchObject({
      id: "team-1",
      score: 100,
      archived: true,
    });
    expect(state.priv.session.answerHistory).toEqual([
      { themeIndex: 0, questionIndex: 0, teamId: "team-1", awarded: 100 },
    ]);
    expect(state.priv.canUndo).toBe(true);
    // Restored at its saved position with score and history intact.
    expect(drive(h, { type: "restore_team", teamId: "team-1" }).t).toBe("ack");
    expect(teamIds(h)).toEqual(["team-1", "team-2"]);
    expect((view(h.core)["teams"] as TeamView[])[0]?.score).toBe(100);
  });

  test("undo after reorder, add and archive restores the archived team's score and frees the question", () => {
    const h = createHarness();
    expect(drive(h, SELECT).t).toBe("ack");
    expect(drive(h, AWARD).t).toBe("ack");
    expect(drive(h, { type: "move_team", teamId: "team-2", direction: "up" }).t).toBe("ack");
    expect(drive(h, { type: "add_team", name: "C" }).t).toBe("ack");
    expect(drive(h, { type: "archive_team", teamId: "team-1" }).t).toBe("ack");
    expect(drive(h, { type: "undo" }).t).toBe("ack");
    const state = snap(h);
    expect(state.priv.session.teams.find((team) => team.id === "team-1")?.score).toBe(0);
    expect(state.priv.session.answerHistory).toEqual([]);
    expect(view(h.core)["answered"]).toEqual([]);
    expect(view(h.core)["stage"]).toBe("board");
    expect(view(h.core)["currentTeamId"]).toBe("team-3");
    expect(state.priv.canUndo).toBe(false);
  });

  test("removing the last active team is refused and the room stays loadable", () => {
    const h = createHarness(markedQuiz(), "owner-sub", { teams: ["A", "B", "C"] });
    expect(drive(h, { type: "adjust_score", teamId: "team-1", delta: 100 }).t).toBe("ack");
    expect(drive(h, { type: "adjust_score", teamId: "team-2", delta: 100 }).t).toBe("ack");
    expect(drive(h, { type: "archive_team", teamId: "team-1" }).t).toBe("ack");
    expect(drive(h, { type: "archive_team", teamId: "team-2" }).t).toBe("ack");
    expect(teamIds(h)).toEqual(["team-3"]);
    const before = view(h.core);
    expect(drive(h, { type: "remove_team", teamId: "team-3" })).toMatchObject({
      t: "nack",
      code: "INVALID_TRANSITION",
    });
    expect(view(h.core)).toEqual(before);
    expect(teamIds(h)).toEqual(["team-3"]);
    expect(view(h.rebuild())["currentTeamId"]).toBe("team-3");
    expect(view(h.core)["currentTeamId"]).toBe("team-3");
  });

  test("crafted rename and recolor commands for archived teams are refused", () => {
    const h = createHarness();
    expect(drive(h, { type: "adjust_score", teamId: "team-1", delta: 100 }).t).toBe("ack");
    expect(drive(h, { type: "archive_team", teamId: "team-1" }).t).toBe("ack");
    expect(drive(h, { type: "rename_team", teamId: "team-1", name: "Nope" })).toMatchObject({
      t: "nack",
      code: "INVALID_TRANSITION",
    });
    expect(drive(h, { type: "set_team_color", teamId: "team-1", colorIndex: 9 })).toMatchObject({
      t: "nack",
      code: "INVALID_TRANSITION",
    });
    const archived = snap(h).priv.session.teams.find((team) => team.id === "team-1");
    expect(archived).toMatchObject({
      id: "team-1",
      name: "Red",
      colorIndex: 0,
      archived: true,
    });
  });

  test("unauthorized and inactive devices cannot mutate teams", () => {
    const h = createHarness();
    const v = viewer(h);
    const viewerAttempt = sendFrame(h.core, v.deviceId, cmdFrame(0, 1, { type: "add_team" }));
    expect(viewerAttempt.close?.code).toBe(1008);
    expect(teamIds(h)).toEqual(["team-1", "team-2"]);

    const co = coHost(h);
    const { rev, epoch } = position(h);
    const stale = first(
      sendFrame(h.core, co.deviceId, cmdFrame(rev, epoch, { type: "add_team", name: "Nope" })),
    );
    expect(stale).toMatchObject({ t: "nack", code: "STALE_EPOCH" });
    expect(teamIds(h)).toEqual(["team-1", "team-2"]);
    // A privileged co-host who has not taken the seat is refused even with the right epoch.
    expect(view(h.core)["currentTeamId"]).toBe("team-1");
  });

  test("the active operator can manage teams but not end or wipe the room", () => {
    const h = createHarness();
    const op = h.core.addOperatorDevice("owner-sub");
    if (!op.ok) throw new Error(op.code);
    const take = first(
      sendFrame(h.core, op.deviceId, { t: "takeover", id: crypto.randomUUID(), expectEpoch: 1 }),
    );
    expect(take.t).toBe("ack");
    const now = position(h);
    const added = first(
      sendFrame(
        h.core,
        op.deviceId,
        cmdFrame(now.rev, now.epoch, { type: "add_team", name: "Phone" }),
      ),
    );
    expect(added.t).toBe("ack");
    expect(teamIds(h)).toContain("team-3");
    const renamed = first(
      sendFrame(
        h.core,
        op.deviceId,
        cmdFrame(now.rev + 1, now.epoch, {
          type: "rename_team",
          teamId: "team-3",
          name: "Phone 2",
        }),
      ),
    );
    expect(renamed.t).toBe("ack");
    const forbidden = first(
      sendFrame(h.core, op.deviceId, cmdFrame(now.rev + 2, now.epoch, { type: "finish_early" })),
    );
    expect(forbidden).toMatchObject({ t: "nack", code: "FORBIDDEN" });
    // The original owner lost the seat and can no longer mutate teams.
    const ownerStale = first(
      sendFrame(
        h.core,
        h.owner.deviceId,
        cmdFrame(now.rev + 2, 1, { type: "remove_team", teamId: "team-3" }),
      ),
    );
    expect(ownerStale).toMatchObject({ t: "nack", code: "STALE_EPOCH" });
  });

  test("seeding keeps stable team ids, archived state, turn and answer history", () => {
    const core = new RoomCore(
      testEnv(new Database(":memory:"), { now: 1_000_000 }, new FakePresence()),
    );
    const body = JSON.stringify({
      quiz: markedQuiz(),
      teams: ["A", "B", "C"],
      seed: {
        scores: [100, 0, 50],
        answered: ["0:0"],
        teamIds: ["alpha", "beta", "gamma"],
        colorIndexes: [9, 1, 5],
        archived: [false, true, false],
        currentTeamId: "gamma",
        answerHistory: [{ themeIndex: 0, questionIndex: 0, teamId: "alpha", awarded: 100 }],
        open: null,
        reveal: false,
        pickedOption: null,
      },
    });
    const created = core.createRoom(body, "s", "S1", newToken());
    if (!created.ok) throw new Error(created.code);
    const snapshot = JSON.parse(core.snapshot(created.deviceId)) as {
      view: { teams: TeamView[]; currentTeamId: string; stage: string };
      priv: {
        session: { teams: (TeamView & { archived?: boolean })[]; answerHistory?: unknown[] };
      };
    };
    expect(snapshot.view.teams.map((team) => team.id)).toEqual(["alpha", "gamma"]);
    expect(snapshot.view.teams.map((team) => team.colorIndex)).toEqual([9, 5]);
    expect(snapshot.view.currentTeamId).toBe("gamma");
    expect(snapshot.priv.session.teams.find((team) => team.id === "beta")?.archived).toBe(true);
    expect(snapshot.priv.session.answerHistory).toEqual([
      { themeIndex: 0, questionIndex: 0, teamId: "alpha", awarded: 100 },
    ]);
    // Invalid seed shapes are refused before any room row is written.
    for (const seed of [
      {
        scores: [0, 0, 0],
        answered: [],
        teamIds: ["a", "a", "b"],
        currentTeamId: "b",
        open: null,
        reveal: false,
        pickedOption: null,
      },
      {
        scores: [0, 0, 0],
        answered: [],
        archived: [true, true, true],
        currentTeamId: "a",
        open: null,
        reveal: false,
        pickedOption: null,
      },
      {
        scores: [0, 0, 0],
        answered: [],
        currentTeamId: "missing",
        open: null,
        reveal: false,
        pickedOption: null,
      },
    ]) {
      const bad = new RoomCore(
        testEnv(new Database(":memory:"), { now: 1_000_000 }, new FakePresence()),
      );
      expect(
        bad.createRoom(JSON.stringify({ quiz: markedQuiz(), teams: ["A", "B", "C"], seed }), "s"),
      ).toEqual({ ok: false, code: "BAD_MESSAGE" });
    }
  });
});

const arenaAccepts = (quiz: unknown) => arenaCreateSchema.shape.quiz.safeParse(quiz).success;

describe("quiz look", () => {
  const appearance = {
    themeMode: "light",
    backgroundColor: "#101828",
    accentColor: "#ff8a00",
    focusColor: "",
    panelOpacity: 0.7,
    backgroundDim: 0.8,
  };

  test("a room with no appearance of its own uses the quiz colours", () => {
    const h = createHarness({ ...markedQuiz(), schema: 3, appearance });
    expect(view(h.core)).toMatchObject({ ...appearance, backgroundImage: "" });
  });

  test("an Arena quiz with colours is accepted, with a background it is not", () => {
    const wire = {
      schema: 3,
      title: "Arena",
      version: "1.0.0",
      themes: [
        {
          name: "T",
          questions: [{ type: "choice", text: "Q", options: ["a", "b"], correct: 0 }],
        },
      ],
    };
    expect(arenaAccepts({ ...wire, appearance })).toBe(true);
    const withMedia = { ...appearance, background: `[[img:${"a".repeat(24)}.webp]]` };
    expect(arenaAccepts({ ...wire, appearance: withMedia })).toBe(false);
  });
});
