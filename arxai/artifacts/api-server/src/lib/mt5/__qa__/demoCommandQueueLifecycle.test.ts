// Demo command queue lifecycle on Postgres: confirm (re-runs arming and
// verification), cancel, orphaned-bridge cleanup, the no-result expiry sweep
// (compare-and-swap against a racing EA result) and the trader's list.
// Arming, the verification gate and the duplicate-EA probe are stubbed.
//
// Run: pnpm run test:demo-command-queue-lifecycle

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

const S = { armed: true, verified: true, blockers: [] as string[], duringGate: null as null | (() => Promise<void>) };
const realArm = await import("../demoArmingService.js");
mock.module("../demoArmingService.js", { namedExports: { ...realArm, isArmedForDemo: async () => S.armed } });
const realVerify = await import("../demoVerificationGate.js");
mock.module("../demoVerificationGate.js", {
  namedExports: {
    ...realVerify,
    runDemoVerificationGate: async () => {
      if (S.duringGate) await S.duringGate();
      return { status: S.verified ? "VERIFIED_DEMO" : "NOT_VERIFIED", blockers: S.blockers, safetyGateSnapshot: { qa: true } };
    },
  },
});
mock.module("../../../routes/mt5.js", { namedExports: { getDuplicateEaProbe: () => ({ suspected: false, reason: null }) } });

const { db, usersTable, mt5DemoCommandsTable, mt5ConnectionTable, securityEventsTable } = await import("@workspace/db");
const { eq, inArray } = await import("drizzle-orm");
const Q = await import("../demoCommandQueue.js");
const { withCompetingWrite } = await import("../../live/__qa__/competingWrite.js");

const TAG = `qa-dcq-${process.pid}-${Date.now()}`;
const EMAILS = [`${TAG}-a@example.test`, `${TAG}-b@example.test`];
let seq = 0;
async function ids() {
  return (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((r) => r.id);
}
async function cleanup() {
  const u = await ids();
  if (!u.length) return;
  await db.delete(securityEventsTable).where(inArray(securityEventsTable.actorUserId, u));
  await db.delete(mt5DemoCommandsTable).where(inArray(mt5DemoCommandsTable.userId, u));
  await db.delete(mt5ConnectionTable).where(inArray(mt5ConnectionTable.userId, u));
  await db.delete(usersTable).where(inArray(usersTable.id, u));
}
await cleanup();
const [U, OTHER] = (await db.insert(usersTable)
  .values(EMAILS.map((email) => ({ email, name: email, role: "USER", isSystemUser: true })))
  .returning({ id: usersTable.id })).map((r) => r.id) as [number, number];
after(cleanup);
beforeEach(() => { S.armed = true; S.verified = true; S.blockers = []; S.duringGate = null; });

async function cmd(o: Partial<typeof mt5DemoCommandsTable.$inferInsert> = {}) {
  const [r] = await db.insert(mt5DemoCommandsTable).values({
    commandId: `${TAG}-c${++seq}`, userId: U, bridgeConnectionId: 1, commandType: "MODIFY_SLTP",
    status: "USER_CONFIRMATION_REQUIRED", payload: { ticket: 1, stopLoss: 1.09, n: seq }, safetyGateSnapshot: {}, ...o,
  } as typeof mt5DemoCommandsTable.$inferInsert).returning();
  return r!;
}
const row = async (commandId: string) => (await db.select().from(mt5DemoCommandsTable).where(eq(mt5DemoCommandsTable.commandId, commandId)))[0]!;
const evTypes = async (userId: number) => (await db.select({ t: securityEventsTable.eventType }).from(securityEventsTable).where(eq(securityEventsTable.actorUserId, userId))).map((r) => r.t);

test("confirm: not found, other trader, wrong state", async () => {
  assert.equal((await Q.confirmCommand({ userId: U, commandId: `${TAG}-none` })).reason, "COMMAND_NOT_FOUND");
  const c = await cmd();
  assert.equal((await Q.confirmCommand({ userId: OTHER, commandId: c.commandId })).reason, "COMMAND_NOT_FOUND");
  const d = await cmd({ status: "DEMO_APPROVED" });
  assert.equal((await Q.confirmCommand({ userId: U, commandId: d.commandId })).reason, "WRONG_STATE:DEMO_APPROVED");
});

test("confirm re-checks arming and verification; either failing BLOCKS the command", async () => {
  const a = await cmd();
  S.armed = false;
  const r = await Q.confirmCommand({ userId: U, commandId: a.commandId });
  assert.deepEqual([r.ok, r.reason], [false, "USER_NO_LONGER_ARMED"]);
  const fa = await row(a.commandId);
  assert.deepEqual([fa.status, fa.reason], ["BLOCKED", "USER_NO_LONGER_ARMED"]);
  assert.ok(fa.terminalAt);

  S.armed = true; S.verified = false; S.blockers = ["HEARTBEAT_STALE", "EA_TOO_OLD"];
  const b = await cmd();
  const r2 = await Q.confirmCommand({ userId: U, commandId: b.commandId });
  assert.equal(r2.reason, "GATE_NOT_VERIFIED:HEARTBEAT_STALE,EA_TOO_OLD");
  const fb = await row(b.commandId);
  assert.equal(fb.status, "BLOCKED");
  assert.deepEqual(fb.safetyGateSnapshot, { qa: true }, "the failing gate's snapshot is kept as evidence");
});

test("confirm approves a ready command without sending anything", async () => {
  const c = await cmd();
  const r = await Q.confirmCommand({ userId: U, commandId: c.commandId, actorIp: "127.0.0.1" });
  assert.equal(r.ok, true);
  const f = await row(c.commandId);
  assert.equal(f.status, "DEMO_APPROVED");
  assert.ok(f.confirmedAt && f.approvedAt);
  assert.equal(f.sentAt, null, "confirmation never dispatches");
  assert.ok((await evTypes(U)).includes("DEMO_COMMAND_APPROVED"));
});

test("cancel: only drafts and unconfirmed commands, never one already approved", async () => {
  const c = await cmd();
  const r = await Q.cancelCommand({ userId: U, commandId: c.commandId, reason: "changed my mind" });
  assert.equal(r.ok, true);
  const f = await row(c.commandId);
  assert.deepEqual([f.status, f.reason], ["BLOCKED", "USER_CANCELLED:changed my mind"]);
  const d = await cmd({ status: "DEMO_APPROVED" });
  assert.equal((await Q.cancelCommand({ userId: U, commandId: d.commandId, reason: "x" })).reason, "WRONG_STATE:DEMO_APPROVED");
  assert.equal((await Q.cancelCommand({ userId: OTHER, commandId: d.commandId, reason: "x" })).reason, "COMMAND_NOT_FOUND");
  const long = await cmd({ status: "DRAFT" });
  await Q.cancelCommand({ userId: U, commandId: long.commandId, reason: "r".repeat(900) });
  assert.equal((await row(long.commandId)).reason!.length, 500);
});

test("orphaned-bridge cleanup: commands bound to an old bridge end, the current bridge's stay", async () => {
  const none = await Q.cancelOrphanedSentCommands({ userId: OTHER });
  assert.deepEqual([none.ok, none.reason], [false, "NO_CURRENT_BRIDGE_CONNECTION"]);

  const [old] = await db.insert(mt5ConnectionTable).values({ userId: U, status: "connected", lastHeartbeat: new Date(Date.now() - 3600_000) } as typeof mt5ConnectionTable.$inferInsert).returning();
  const [revoked] = await db.insert(mt5ConnectionTable).values({ userId: U, status: "revoked", lastHeartbeat: new Date(), tokenRevokedAt: new Date() } as typeof mt5ConnectionTable.$inferInsert).returning();
  const [current] = await db.insert(mt5ConnectionTable).values({ userId: U, status: "connected", lastHeartbeat: new Date() } as typeof mt5ConnectionTable.$inferInsert).returning();
  const sent = await cmd({ status: "SENT_TO_MT5_DEMO", bridgeConnectionId: old!.id });
  const approved = await cmd({ status: "DEMO_APPROVED", bridgeConnectionId: revoked!.id });
  const mine = await cmd({ status: "DEMO_APPROVED", bridgeConnectionId: current!.id });
  const filled = await cmd({ status: "FILLED_DEMO", bridgeConnectionId: old!.id });

  const r = await Q.cancelOrphanedSentCommands({ userId: U });
  assert.equal(r.ok, true);
  assert.equal(r.currentBridgeConnectionId, current!.id, "freshest non-revoked bridge wins");
  assert.ok(r.cancelledCommandIds.includes(sent.commandId));
  assert.ok(r.cancelledCommandIds.includes(approved.commandId));
  assert.deepEqual([(await row(sent.commandId)).status, (await row(sent.commandId)).reason], ["FAILED", "EXPIRED_ORPHANED_BRIDGE_COMMAND"]);
  assert.equal((await row(approved.commandId)).status, "BLOCKED");
  assert.equal((await row(mine.commandId)).status, "DEMO_APPROVED");
  assert.equal((await row(filled.commandId)).status, "FILLED_DEMO");
});

test("expiry sweep: a sent command with no EA result fails after TTL + grace; results, fills and young rows stand", async () => {
  const now = new Date();
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const stale = await cmd({ status: "SENT_TO_MT5_DEMO", sentAt: ago(Q.DEMO_COMMAND_TTL_MS + Q.DEMO_COMMAND_RESULT_GRACE_MS + 5_000) });
  const young = await cmd({ status: "SENT_TO_MT5_DEMO", sentAt: ago(Q.DEMO_COMMAND_TTL_MS) });
  const ticketed = await cmd({ status: "SENT_TO_MT5_DEMO", sentAt: ago(3600_000), brokerTicket: "123" });
  const otherUser = await cmd({ userId: OTHER, status: "SENT_TO_MT5_DEMO", sentAt: ago(3600_000) });

  const r = await Q.expireStaleSentCommands({ userId: U, now });
  assert.deepEqual(r.expiredCommandIds, [stale.commandId]);
  const f = await row(stale.commandId);
  assert.deepEqual([f.status, f.reason], ["FAILED", Q.DEMO_EXPIRED_NO_RESULT_REASON]);
  assert.equal((await row(young.commandId)).status, "SENT_TO_MT5_DEMO");
  assert.equal((await row(ticketed.commandId)).status, "SENT_TO_MT5_DEMO", "a reported ticket is never expired");
  assert.equal((await row(otherUser.commandId)).status, "SENT_TO_MT5_DEMO", "user scope respected");

  const custom = await Q.expireStaleSentCommands({ userId: OTHER, olderThanMs: 60_000, now });
  assert.deepEqual(custom.expiredCommandIds, [otherUser.commandId]);
});

test("expiry sweep loses cleanly to an EA result that lands first", async () => {
  const now = new Date();
  const c = await cmd({ status: "SENT_TO_MT5_DEMO", sentAt: new Date(now.getTime() - 3600_000) });
  // The EA result lands between the sweep's read and its write.
  const fn = `qa_dcq_race_${process.pid}`;
  const { sql } = await import("drizzle-orm");
  await db.execute(sql.raw(`create or replace function ${fn}() returns trigger language plpgsql as $$
    begin if old.command_id = '${c.commandId}' and new.status = 'FAILED' then
      update mt5_demo_commands set status = 'FILLED_DEMO' where id = old.id and status = 'SENT_TO_MT5_DEMO';
      return null; end if; return new; end $$;`));
  await db.execute(sql.raw(`create trigger ${fn} before update on mt5_demo_commands for each row when (pg_trigger_depth() = 0) execute function ${fn}()`));
  try {
    const r = await Q.expireStaleSentCommands({ userId: U, now });
    assert.ok(!r.expiredCommandIds.includes(c.commandId));
  } finally {
    await db.execute(sql.raw(`drop trigger if exists ${fn} on mt5_demo_commands`));
    await db.execute(sql.raw(`drop function if exists ${fn}()`));
  }
  assert.equal((await row(c.commandId)).status, "FILLED_DEMO", "the real result stands");
});

test("the trader's list is the NEWEST page, newest first; get is owner-scoped", async () => {
  await db.delete(mt5DemoCommandsTable).where(eq(mt5DemoCommandsTable.userId, OTHER));
  const made = [];
  for (let i = 0; i < 5; i++) made.push(await cmd({ userId: OTHER, status: "DRAFT" }));
  const page = await Q.listUserCommands({ userId: OTHER, limit: 2 });
  assert.deepEqual(page.map((r) => r.commandId), [made[4]!.commandId, made[3]!.commandId]);
  assert.equal((await Q.listUserCommands({ userId: OTHER, limit: 0 })).length, 1, "limit floors at 1");
  assert.equal((await Q.getUserCommand(OTHER, made[0]!.commandId))?.id, made[0]!.id);
  assert.equal(await Q.getUserCommand(U, made[0]!.commandId), null);
});

test("dispatchApprovedCommand goes through the single consumer", async () => {
  const c = await cmd({ status: "USER_CONFIRMATION_REQUIRED" });
  const r = await Q.dispatchApprovedCommand({ userId: U, commandId: c.commandId });
  assert.deepEqual([r.ok, r.reason], [false, "WRONG_STATE:USER_CONFIRMATION_REQUIRED"]);
  assert.equal((await row(c.commandId)).status, "USER_CONFIRMATION_REQUIRED");
});

test("confirm loses to a cancel that lands while the gate runs: the command stays cancelled", async () => {
  const c = await cmd();
  S.duringGate = async () => { await Q.cancelCommand({ userId: U, commandId: c.commandId, reason: "changed mind" }); };
  const r = await Q.confirmCommand({ userId: U, commandId: c.commandId });
  assert.deepEqual([r.ok, r.reason], [false, "WRONG_STATE:BLOCKED"]);
  const f = await row(c.commandId);
  assert.deepEqual([f.status, f.reason], ["BLOCKED", "USER_CANCELLED:changed mind"], "never revived to DEMO_APPROVED");
  assert.equal(f.approvedAt, null);
});

test("cancel loses to a confirm that lands first: the approved command stands", async () => {
  const c = await cmd();
  const r = await withCompetingWrite(
    "update mt5_demo_commands set status = 'DEMO_APPROVED' where command_id = $1", [c.commandId],
    () => Q.cancelCommand({ userId: U, commandId: c.commandId, reason: "late" }),
  );
  assert.deepEqual([r.ok, r.reason], [false, "WRONG_STATE:DEMO_APPROVED"]);
  assert.equal((await row(c.commandId)).status, "DEMO_APPROVED");
});

test("orphan cleanup loses to an EA fill that lands first: the fill stands", async () => {
  const [old] = await db.insert(mt5ConnectionTable).values({ userId: U, status: "connected", lastHeartbeat: new Date(Date.now() - 7200_000) } as typeof mt5ConnectionTable.$inferInsert).returning();
  await db.insert(mt5ConnectionTable).values({ userId: U, status: "connected", lastHeartbeat: new Date(Date.now() + 60_000) } as typeof mt5ConnectionTable.$inferInsert);
  const sent = await cmd({ status: "SENT_TO_MT5_DEMO", bridgeConnectionId: old!.id });
  const r = await withCompetingWrite(
    "update mt5_demo_commands set status = 'FILLED_DEMO' where command_id = $1", [sent.commandId],
    () => Q.cancelOrphanedSentCommands({ userId: U }),
  );
  assert.ok(!r.cancelledCommandIds.includes(sent.commandId));
  const f = await row(sent.commandId);
  assert.deepEqual([f.status, f.reason], ["FILLED_DEMO", null], "a just-filled command is never failed as orphaned");
});
