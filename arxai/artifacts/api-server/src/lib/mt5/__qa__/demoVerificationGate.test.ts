// Demo verification gate and demo arming on a real database. The gate is
// read-only: it never arms, never dispatches, and always reports
// canDispatchToMt5=false. Arming only flips the per-user execution mode.
//
// Pins: the freshest non-revoked bridge row is judged and older rows are listed
// as ignored with their reasons; a missing, revoked, silent or stale bridge
// blocks; only an EA-reported demo or contest account passes, a live/real or
// unreported account blocks, and server/broker names are evidence only; a bridge
// whose liveLocked flag is off blocks; the account login is masked to its last
// four digits; a duplicate-EA suspicion warns without blocking. Arming needs a
// verified demo bridge and is audited either way; disarming always works.
//
// Run: pnpm --filter @workspace/api-server run test:demo-verification-gate

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { db, usersTable, mt5ConnectionTable, mt5UserExecutionModeTable, securityEventsTable } from "@workspace/db";
import { runDemoVerificationGate } from "../demoVerificationGate.js";
import { armDemoExecution, disarmDemoExecution, getCurrentArmState, isArmedForDemo } from "../demoArmingService.js";

const EMAIL = `qa-demo-gate-${process.pid}-${Date.now()}@example.test`;
let U = 0;
const NO_DUP: { suspected: boolean; reason: string | null } = { suspected: false, reason: null };
const secsAgo = (s: number) => new Date(Date.now() - s * 1000);
type Row = Partial<typeof mt5ConnectionTable.$inferInsert>;

async function bridges(...rows: Row[]): Promise<number[]> {
  await db.delete(mt5ConnectionTable).where(eq(mt5ConnectionTable.userId, U));
  if (!rows.length) return [];
  const out = await db.insert(mt5ConnectionTable)
    .values(rows.map((r) => ({ userId: U, status: "connected", lastHeartbeat: secsAgo(2), accountType: "demo", eaVersion: "1.50", ...r })))
    .returning({ id: mt5ConnectionTable.id });
  return out.map((r) => r.id);
}
const gate = (dup = NO_DUP) => runDemoVerificationGate({ userId: U, duplicateEaProbe: dup });
const check = (r: Awaited<ReturnType<typeof gate>>, key: string) => r.checks.find((c) => c.key === key);

before(async () => {
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: EMAIL, role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  U = u!.id;
});
after(async () => {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, [EMAIL]))).map((r) => r.id);
  if (!ids.length) return;
  await db.delete(securityEventsTable).where(inArray(securityEventsTable.actorUserId, ids));
  await db.delete(mt5UserExecutionModeTable).where(inArray(mt5UserExecutionModeTable.userId, ids));
  await db.delete(mt5ConnectionTable).where(inArray(mt5ConnectionTable.userId, ids));
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
});

test("no bridge: not ready, and the account type reads as none", async () => {
  await bridges();
  const r = await gate();
  assert.equal(r.status, "NOT_READY");
  assert.deepEqual(r.blockers, ["NO_BRIDGE_CONNECTION", "ACCOUNT_TYPE_NOT_REPORTED"]);
  assert.equal(r.evidence.accountTypeReported, "none");
  assert.equal(r.evidence.selectedBridgeConnectionId, null);
  assert.equal(check(r, "heartbeat_fresh"), undefined, "no heartbeat check without a bridge");
  assert.equal(r.canDispatchToMt5, false);
  assert.match(r.headline, /^NOT READY: 2 blockers/);
});

test("a fresh demo bridge verifies; older rows are ignored with reasons; the login is masked", async () => {
  const [fresh] = await bridges(
    { accountNumber: "40129717", serverName: "MetaQuotes-Demo", brokerName: "MetaQuotes Software Corp." },
    { lastHeartbeat: secsAgo(900), accountType: "unknown", eaVersion: null },
    { lastHeartbeat: null },
    { tokenRevokedAt: new Date(), lastHeartbeat: secsAgo(1) },
  );
  const r = await gate();
  assert.equal(r.status, "VERIFIED_DEMO", JSON.stringify(r.blockers));
  assert.deepEqual(r.blockers, []);
  assert.equal(r.evidence.selectedBridgeConnectionId, fresh, "the freshest non-revoked row wins over a fresher revoked one");
  assert.equal(r.evidence.selectedAccountLoginMasked, "***9717");
  assert.equal(r.evidence.serverNameHintsDemo, true);
  assert.equal(r.evidence.brokerNameHintsDemo, true);
  assert.equal(r.evidence.accountTypeExplicit, true);
  assert.equal(r.evidence.selectedHeartbeatFresh, true);
  assert.equal(r.evidence.ignoredOlderConnectionsCount, 3);
  const why = r.evidence.ignoredOlderConnectionsReason!;
  for (const s of ["heartbeat_stale(", "accountType_unknown", "no_ea_version", "no_heartbeat", "token_revoked"]) assert.ok(why.includes(s), s);
  assert.equal(check(r, "older_connection_rows_ignored")!.status, "WARN");
  assert.equal(check(r, "no_duplicate_ea")!.status, "PASS");
  assert.equal(check(r, "safety_envelope_intact")!.status, "PASS");
  assert.match(r.headline, /^Demo account VERIFIED/);
  assert.equal(r.canDispatchToMt5, false, "verification never dispatches");
  assert.match(r.canDispatchToMt5Reason, /defers to per-user dispatch gate/);
});

test("a contest account passes as demo; a duplicate-EA suspicion warns without blocking", async () => {
  await bridges({ accountType: "CONTEST" });
  const r = await gate({ suspected: true, reason: "two IPs" });
  assert.equal(r.status, "VERIFIED_DEMO");
  assert.equal(r.evidence.accountTypeReported, "contest");
  const dup = check(r, "no_duplicate_ea")!;
  assert.equal(dup.status, "WARN");
  assert.match(dup.detail, /^two IPs \(Observation only/);
  assert.equal(r.evidence.serverNameHintsDemo, false);
});

test("live, real and unreported accounts block, whatever the server name says", async () => {
  for (const [accountType, blocker, reported] of [
    ["live", "ACCOUNT_TYPE_IS_LIVE", "live"], ["REAL", "ACCOUNT_TYPE_IS_LIVE", "real"], ["unknown", "ACCOUNT_TYPE_NOT_REPORTED", "unknown"], ["weird", "ACCOUNT_TYPE_NOT_REPORTED", "unknown"],
  ] as const) {
    await bridges({ accountType, serverName: "Broker-Demo" });
    const r = await gate();
    assert.equal(r.status, "NOT_READY", accountType);
    assert.deepEqual(r.blockers, [blocker], accountType);
    assert.equal(r.evidence.accountTypeReported, reported);
    assert.equal(r.evidence.serverNameHintsDemo, true, "recorded, never a substitute");
  }
});

test("a revoked, silent or stale bridge blocks, and so does a bridge with its live lock off", async () => {
  await bridges({ tokenRevokedAt: new Date() });
  assert.deepEqual((await gate()).blockers, ["BRIDGE_TOKEN_REVOKED"]);

  await bridges({ lastHeartbeat: null });
  const silent = await gate();
  assert.deepEqual(silent.blockers, ["NO_HEARTBEAT"]);
  assert.equal(silent.evidence.heartbeatAgeSeconds, null);

  await bridges({ lastHeartbeat: secsAgo(120) });
  const stale = await gate();
  assert.deepEqual(stale.blockers, ["HEARTBEAT_STALE"]);
  assert.match(check(stale, "heartbeat_fresh")!.detail, /must be < 15s/);
  assert.equal(stale.evidence.selectedHeartbeatFresh, false);

  await bridges({ liveLocked: false });
  const unlocked = await gate();
  assert.deepEqual(unlocked.blockers, ["ENVELOPE_BROKEN"]);
  assert.equal(check(unlocked, "safety_envelope_intact")!.status, "FAIL");
  assert.match(unlocked.canDispatchToMt5Reason, /^DEMO_VERIFICATION_NOT_READY — 1 blocker\./);
});

test("arming: refused and audited without a verified demo bridge; stored and audited with one; disarm always works", async () => {
  const fresh = await getCurrentArmState(U);
  assert.deepEqual(fresh, { mode: "MT5_DEMO_READ_ONLY", armedAt: null, disarmedAt: null, disarmedReason: null }, "first read creates the read-only row");
  assert.equal(await isArmedForDemo(U), false);

  await bridges({ accountType: "live" });
  const refused = await armDemoExecution({ userId: U, actorIp: "127.0.0.1" });
  assert.equal(refused.ok, false);
  assert.equal(refused.mode, "MT5_DEMO_READ_ONLY");
  assert.ok(refused.refusalReason);
  assert.deepEqual(refused.readiness.blockers, ["ACCOUNT_TYPE_IS_LIVE"]);
  assert.equal(await isArmedForDemo(U), false);

  const [bridge] = await bridges({});
  const armed = await armDemoExecution({ userId: U });
  assert.equal(armed.ok, true, armed.refusalReason);
  assert.equal(armed.mode, "MT5_DEMO_EXECUTION");
  assert.ok(armed.armedAt);
  assert.equal(await isArmedForDemo(U), true);
  const [row] = await db.select().from(mt5UserExecutionModeTable).where(eq(mt5UserExecutionModeTable.userId, U));
  assert.deepEqual([row!.armedByUserId, row!.disarmedAt, (row!.lastArmGateSnapshot as { status: string }).status], [U, null, "VERIFIED_DEMO"]);

  const off = await disarmDemoExecution({ userId: U, reason: "x".repeat(600) });
  assert.deepEqual([off.ok, off.mode, off.armedAt], [true, "MT5_DEMO_READ_ONLY", null]);
  assert.equal(await isArmedForDemo(U), false);
  const after = await getCurrentArmState(U);
  assert.equal(after.disarmedReason!.length, 500, "the stored reason is capped");

  const events = (await db.select().from(securityEventsTable).where(eq(securityEventsTable.actorUserId, U))).map((e) => e.eventType).sort();
  assert.deepEqual(events, ["DEMO_EXECUTION_ARMED", "DEMO_EXECUTION_ARM_DENIED", "DEMO_EXECUTION_DISARMED"]);
  const armedEvent = (await db.select().from(securityEventsTable).where(eq(securityEventsTable.actorUserId, U)))
    .find((e) => e.eventType === "DEMO_EXECUTION_ARMED")!;
  assert.equal((armedEvent.metadata as { bridgeConnectionId: number }).bridgeConnectionId, bridge);
});
